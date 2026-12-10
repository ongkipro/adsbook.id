// PR-46…PR-48 (T-73…T-76): store setup through MCP — products, warehouses, bank accounts — on the
// admin's own code paths, gated by the new permissions and the admin role matrix.
import assert from "node:assert/strict";
import test from "node:test";

import { addSellerBankAccount, parseSellerBankAccountInput, SellerBankAccountError } from "../../seller-bank-account.ts";
import { handleAuthorize } from "../consent.ts";
import { MCP_PERMISSIONS, readMcpSettings, roleAllows } from "../grants.ts";
import { offerablePermissions, registerClient } from "../oauth.ts";
import { handleMcpRequest, MCP_TOOLS } from "../server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW, REDIRECT } from "../testing.ts";

const A = hostOf("toko-a");
const SETUP = ["mcp:catalog:write", "mcp:warehouse:write", "mcp:payment:write"];
const ALL_OFFERED = "mcp:read,mcp:landing:write,mcp:tracking:write,mcp:catalog:write,mcp:warehouse:write,mcp:payment:write";

async function setup(permissions: string[], options: { role?: "owner" | "advertiser"; offered?: string; mengantarKey?: boolean; env?: Record<string, unknown> } = {}) {
  const db = mcpTenant("toko-a");
  db.sqlite.prepare("UPDATE stores SET mcp_permissions = ?").run(options.offered ?? ALL_OFFERED);
  if (options.mengantarKey === false) db.sqlite.exec("UPDATE stores SET mengantar_api_key = NULL");
  const user = options.role === "advertiser" ? "ads@toko-a.test" : "owner@toko-a.test";
  const { access } = await connect(db, "toko-a", user, options.role ?? "owner", permissions);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a", options.env), db, request, nowMs: NOW });
  return { db, call: (name: string, args: Record<string, unknown> = {}) => callTool(handle, A, access, name, args) };
}

function mockMengantar() {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: typeof init?.body === "string" ? init.body : "" });
    const json = (data: unknown) => new Response(JSON.stringify({ status: "success", data }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/address/search")) {
      return json([{ _id: "area-sukmajaya", DISTRICT_NAME: "Sukmajaya", SUBDISTRICT_NAME: "Mekarjaya", CITY_NAME: "Kota Depok", PROVINCE_NAME: "Jawa Barat", ZIP_CODE: "16411" }]);
    }
    if (url.endsWith("/address") && method === "POST") return json({ _id: "pickup-1" });
    if (url.endsWith("/address")) return json([]);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

test("T-73: the setup permissions follow the admin role matrix, start off, and payment is ticked on purpose", async () => {
  assert.deepEqual(SETUP.filter((permission) => !MCP_PERMISSIONS.includes(permission as never)), []);
  for (const permission of SETUP) {
    assert.equal(roleAllows("owner", permission as never), true, permission);
    assert.equal(roleAllows("admin", permission as never), true, permission);
    assert.equal(roleAllows("customer_service", permission as never), false, permission);
  }
  assert.equal(roleAllows("advertiser", "mcp:catalog:write"), true, "advertiser holds /api/admin/products");
  assert.equal(roleAllows("advertiser", "mcp:warehouse:write"), false);
  assert.equal(roleAllows("advertiser", "mcp:payment:write"), false);

  // A store that has not turned them on offers none of them (the 0090 default list).
  const offered = (await readMcpSettings(mcpTenant("toko-b"))).offered;
  for (const permission of SETUP) assert.equal(offered.includes(permission as never), false, permission);

  // Consent: catalog and warehouse pre-ticked, payment unticked and named as risky.
  const db = mcpTenant("toko-a");
  db.sqlite.prepare("UPDATE stores SET mcp_permissions = ?").run(ALL_OFFERED);
  const { client_id } = (await (await registerClient(db, { client_name: "Claude Code", redirect_uris: [REDIRECT] }, NOW)).json()) as { client_id: string };
  const url = new URL(`${A}/oauth/authorize`);
  for (const [key, value] of Object.entries({ response_type: "code", client_id, redirect_uri: REDIRECT, state: "s", code_challenge: "a".repeat(43), code_challenge_method: "S256" })) url.searchParams.set(key, value);
  const view = (await handleAuthorize({
    db,
    request: new Request(url),
    session: { username: "owner@toko-a.test", role: "owner", mustChangePassword: false },
    settings: await readMcpSettings(db),
    storeName: "Toko A",
    nowMs: NOW,
  })) as { options: Array<{ permission: string; label: string; checked: boolean }> };
  const option = (permission: string) => view.options.find((item) => item.permission === permission)!;
  assert.equal(option("mcp:catalog:write").checked, true);
  assert.equal(option("mcp:warehouse:write").checked, true);
  assert.equal(option("mcp:payment:write").checked, false);
  assert.match(option("mcp:payment:write").label, /berisiko/);
  assert.deepEqual(offerablePermissions(["mcp:read", ...SETUP] as never, "advertiser", [...MCP_PERMISSIONS]), ["mcp:read", "mcp:catalog:write"]);
});

test("T-73: the overview lists the open required setup steps", async () => {
  const { call } = await setup(["mcp:read"]);
  const overview = await call("store_get_overview");
  assert.equal(overview.isError, false, overview.text);
  const setupInfo = JSON.parse(overview.text).setup;
  assert.equal(setupInfo.ready_for_buyers, false);
  const required = setupInfo.open_steps.filter((step: { required: boolean }) => step.required).map((step: { id: string }) => step.id);
  assert.ok(required.includes("warehouse") || required.includes("payment"), JSON.stringify(setupInfo.open_steps));
  assert.ok(setupInfo.open_steps.every((step: { admin_path: string }) => step.admin_path.startsWith("/admin")));
});

test("T-74: products_create is the admin's create path; set_active has the admin's publication check", async () => {
  const { db, call } = await setup(["mcp:read", "mcp:catalog:write"], { role: "advertiser" });
  const base = { title: "Kopi Gayo", slug: "kopi-gayo", category: "Minuman", variants: [{ sku: "KOPI-200", title: "200 gr", price: 75000, weight_grams: 250 }] };

  const created = await call("products_create", base);
  assert.equal(created.isError, false, created.text);
  const { product_id, active } = JSON.parse(created.text);
  assert.equal(active, false, "a draft unless asked");
  const row = db.sqlite.prepare("SELECT title, is_active, product_type FROM products WHERE id = ?").get(Number(product_id)) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { title: "Kopi Gayo", is_active: 0, product_type: "physical" });

  assert.match((await call("products_create", { ...base, variants: [{ ...base.variants[0], sku: "KOPI-X" }] })).text, /Slug produk sudah dipakai/);
  assert.match((await call("products_create", { ...base, slug: "kopi-lain" })).text, /SKU KOPI-200 sudah dipakai/);
  assert.equal((await call("products_create", { ...base, slug: "x", image_path: "/assets/uploads/../secret.webp" })).isError, true);

  const refused = await call("products_set_active", { product_id, is_active: true });
  assert.match(refused.text, /wajib memiliki gambar/);
  db.sqlite.prepare("UPDATE products SET image_url = '/assets/uploads/2026-12-10/k.webp' WHERE id = ?").run(Number(product_id));
  assert.equal((await call("products_set_active", { product_id, is_active: true })).isError, false);
  assert.equal((db.sqlite.prepare("SELECT is_active FROM products WHERE id = ?").get(Number(product_id)) as { is_active: number }).is_active, 1);

  const readOnly = await setup(["mcp:read"]);
  assert.match((await readOnly.call("products_create", base)).text, /mcp:catalog:write/);
});

test("T-75: warehouses go through lib/warehouses with the store's Mengantar pickup; with no key at all the search refuses", async () => {
  const noKey = await setup(["mcp:read", "mcp:warehouse:write"], { mengantarKey: false });
  const fields = { name: "Gudang Depok", contact_name: "Budi", contact_phone: "081234567890", origin_area_id: "area-sukmajaya", origin_label: "Mekarjaya, Sukmajaya", city: "Kota Depok", province: "Jawa Barat", address: "Jl. Kenanga 5" };
  // Neither the store's key nor the platform's: no origin can be found.
  const refused = await noKey.call("locations_search", { query: "Sukmajaya" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /API key Mengantar/);

  const mengantar = mockMengantar();
  try {
    const { db, call } = await setup(["mcp:read", "mcp:warehouse:write"]);
    const found = JSON.parse((await call("locations_search", { query: "Sukmajaya" })).text);
    assert.equal(found.items[0].id, "area-sukmajaya");

    const added = await call("warehouses_add", fields);
    assert.equal(added.isError, false, added.text);
    const warehouse = JSON.parse(added.text).warehouse;
    assert.equal(warehouse.primary, true, "the first warehouse is primary");
    assert.equal(warehouse.ready, true);
    assert.equal((db.sqlite.prepare("SELECT pickup_address_id FROM warehouses").get() as { pickup_address_id: string }).pickup_address_id, "pickup-1");
    assert.ok(mengantar.calls.some((item) => item.method === "POST" && item.body.includes("PICKUP_AUTOFILL=area-sukmajaya")));

    const updated = await call("warehouses_update", { warehouse_id: warehouse.id, contact_name: "Sari" });
    assert.equal(updated.isError, false, updated.text);
    const after = JSON.parse(updated.text).warehouse;
    assert.equal(after.contact_name, "Sari");
    assert.equal(after.address, "Jl. Kenanga 5", "fields left out keep their value");
    assert.match((await call("warehouses_add", { ...fields, contact_phone: "0812-abc-xyz" })).text, /Telepon PIC/);
  } finally {
    mengantar.restore();
  }
});

test("T-76: bank accounts — add only, the admin's cap and duplicate check, numbers masked", async () => {
  const { db, call } = await setup(["mcp:read", "mcp:payment:write"]);
  const account = { bank_code: "BCA", account_holder: "Budi Santoso", account_number: "1234567890" };
  const added = await call("bank_accounts_add", account);
  assert.equal(added.isError, false, added.text);
  assert.match((await call("bank_accounts_add", account)).text, /sudah tersimpan/);
  assert.match((await call("bank_accounts_add", { ...account, account_number: "12ab" })).text, /./);

  const listed = (await call("bank_accounts_list")).text;
  assert.match(listed, /•••• 7890/);
  assert.doesNotMatch(listed, /1234567890/, "never a full account number");
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS n FROM seller_bank_accounts").get() as { n: number }).n, 1);

  // No MCP tool can change or remove where buyers pay.
  const bankTools = MCP_TOOLS.filter((tool) => tool.permission === "mcp:payment:write").map((tool) => tool.name).sort();
  assert.deepEqual(bankTools, ["bank_accounts_add", "bank_accounts_list"]);

  // The add path the admin route also calls: its duplicate answer is a 409.
  await assert.rejects(addSellerBankAccount(db, 1, parseSellerBankAccountInput(account)), (error) => error instanceof SellerBankAccountError && error.status === 409);

  const advertiser = await setup(["mcp:read", "mcp:catalog:write"], { role: "advertiser" });
  assert.equal((await advertiser.call("bank_accounts_add", account)).isError, true);
});

test("ADR-045: before the store saves its own key, MCP finds the origin on adsbook.id's key and saves the warehouse with its origin only; the platform key never registers a pickup", async () => {
  const mengantar = mockMengantar();
  try {
    const { db, call } = await setup(["mcp:read", "mcp:warehouse:write"], { mengantarKey: false, env: { PLATFORM_MENGANTAR_API_KEY: "platform-key-adsbook" } });
    const found = JSON.parse((await call("locations_search", { query: "Sukmajaya" })).text);
    assert.equal(found.items[0].id, "area-sukmajaya");
    assert.ok(mengantar.calls.every((item) => item.url.includes("/api/public/platform-key-adsbook/address/search")), "the search ran on the platform key");

    const before = mengantar.calls.length;
    const added = await call("warehouses_add", { name: "Gudang Depok", contact_name: "Budi", contact_phone: "081234567890", origin_area_id: "area-sukmajaya", origin_label: "Mekarjaya, Sukmajaya", city: "Kota Depok", province: "Jawa Barat", address: "Jl. Kenanga 5" });
    assert.equal(added.isError, false, added.text);
    assert.equal(mengantar.calls.length, before, "no pickup address was registered on the platform's account");
    const row = db.sqlite.prepare("SELECT origin_area_id, pickup_address_id FROM warehouses").get() as { origin_area_id: string; pickup_address_id: string };
    assert.deepEqual({ ...row }, { origin_area_id: "area-sukmajaya", pickup_address_id: "" });
  } finally {
    mengantar.restore();
  }
});

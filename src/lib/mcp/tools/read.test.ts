// T-64 (PR-39): every read tool on a seeded store, and no secret or buyer field in any answer.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import { handleMcpRequest } from "../server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW } from "../testing.ts";

const A = hostOf("toko-a");

test("read tools answer with their shapes and leak nothing", async () => {
  const db = mcpTenant("toko-a");
  db.sqlite.exec(`INSERT INTO landing_pages (id, slug, title, product_id, is_active, created_at, updated_at) VALUES ('lp-1', 'madu-promo', 'Madu Promo', '10001', 1, '2026-12-01', '2026-12-01')`);
  const { access } = await connect(db, "toko-a", "cs@toko-a.test", "customer_service", ["mcp:read"]);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  const answers: string[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await callTool(handle, A, access, name, args);
    assert.equal(result.isError, false, `${name}: ${result.text}`);
    answers.push(result.text);
    return result.json;
  };

  const overview = await call("store_get_overview");
  assert.equal(overview.slug, "toko-a");
  assert.equal(overview.plan_state, "preview");
  assert.equal(overview.setup.has_meta_capi_token, true);
  assert.deepEqual(overview.you.permissions, ["mcp:read"]);

  const products = await call("products_list");
  assert.deepEqual(products.products.map((p: any) => [p.id, p.title, p.price_min]), [["10001", "Madu Hutan", 89000]]);
  const product = await call("products_get", { product_id: "10001" });
  assert.deepEqual(product.variants.map((v: any) => [v.id, v.price, v.compare_price]), [["20001", 89000, 120000]]);
  assert.equal(product.image_url, `${A}/assets/uploads/madu.webp`);

  const pages = await call("landing_pages_list");
  assert.equal(pages.landing_pages[0].status, "live");
  assert.equal(pages.landing_pages[0].live_url, `${A}/madu-promo`);
  const page = await call("landing_pages_get", { id: "lp-1" });
  assert.equal(page.admin_edit_url, `${A}/admin/landing-pages/lp-1/edit`);
  // The link must land on a real admin route (the browser check found a 404 here).
  assert.ok(existsSync(new URL("../../../pages/admin/landing-pages/[id]/edit.astro", import.meta.url)));
  const guide = await call("landing_pages_section_guide");
  assert.ok(guide.reserved_slugs.includes("admin"));
  assert.match(guide.section_types.html.note, /Not allowed/);

  const tracking = await call("tracking_get_status");
  assert.equal(tracking.capi_token_set, true);
  assert.equal(tracking.meta_pixel_id, "1234567890");

  const everything = answers.join("\n");
  for (const secret of ["EAAB-secret-capi-token", "autolaris-secret", "mengantar-secret", "Budi Pembeli", "081299998888", "Jl. Rahasia", "password_hash"]) {
    assert.equal(everything.includes(secret), false, `a read tool returned ${secret}`);
  }

  // A CS grant cannot write.
  const write = await callTool(handle, A, access, "landing_pages_create_draft", { slug: "cs-page", title: "x", product_id: "10001" });
  assert.equal(write.isError, true);
});

test("an unknown product or page is a readable error, not a crash", async () => {
  const db = mcpTenant("toko-a");
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  assert.match((await callTool(handle, A, access, "products_get", { product_id: "999" })).text, /tidak ada/);
  assert.match((await callTool(handle, A, access, "landing_pages_get", { id: "nope" })).text, /tidak ada/);
  assert.equal((await callTool(handle, A, access, "products_get", { product_id: "1 OR 1=1" })).isError, true);
});

// T-65 (PR-40): landing page write tools.
import assert from "node:assert/strict";
import test from "node:test";

import { handleMcpRequest } from "../server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW } from "../testing.ts";

const A = hostOf("toko-a");
const sections = [
  { type: "headline", content_config: { text: "Madu hutan asli", size: "large" } },
  { type: "bullet_list", content_config: { items: ["Panen liar", "Tanpa gula"] } },
  { type: "form", form_config: { mode: "hybrid" } },
];

async function setup(role: "owner" | "advertiser", permissions: string[]) {
  const db = mcpTenant("toko-a", { publishOffered: true });
  const username = role === "owner" ? "owner@toko-a.test" : "ads@toko-a.test";
  const { access } = await connect(db, "toko-a", username, role, permissions);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request, nowMs: NOW });
  return { db, call: (name: string, args: Record<string, unknown>) => callTool(handle, A, access, name, args) };
}

test("create draft: is_active = 0 even when asked otherwise, preview and admin URLs returned", async () => {
  const { db, call } = await setup("advertiser", ["mcp:read", "mcp:landing:write"]);
  const created = await call("landing_pages_create_draft", { slug: "madu-promo", title: "Madu Promo", product_id: "10001", sections, is_active: 1 });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.status, "draft");
  assert.equal(created.json.live_url, null);
  assert.equal(created.json.preview_url, `${A}/madu-promo?preview=1`);
  assert.equal(created.json.sections.length, 3);
  assert.equal(db.sqlite.prepare("SELECT is_active FROM landing_pages WHERE slug = 'madu-promo'").get()?.is_active, 0);
});

test("refusals: reserved slug, taken slug, unknown product, bad section — nothing written", async () => {
  const { db, call } = await setup("advertiser", ["mcp:read", "mcp:landing:write"]);
  const count = () => Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM landing_pages").get()?.n);
  const before = count();
  const reserved = await call("landing_pages_create_draft", { slug: "admin", title: "x", product_id: "10001" });
  assert.equal(reserved.isError, true);
  assert.match(reserved.text, /admin|slug/i);
  assert.equal((await call("landing_pages_create_draft", { slug: "ok-page", title: "x", product_id: "424242" })).isError, true);
  assert.equal((await call("landing_pages_create_draft", { slug: "ok-page", title: "x", product_id: "10001", sections: [{ type: "headline", content_config: {} }] })).isError, true);
  assert.equal(count(), before);
  assert.equal((await call("landing_pages_create_draft", { slug: "ok-page", title: "x", product_id: "10001" })).isError, false);
  const taken = await call("landing_pages_create_draft", { slug: "ok-page", title: "y", product_id: "10001" });
  assert.match(taken.text, /sudah dipakai/);
});

test("html sections: refused for an advertiser, allowed for the owner (admin parity)", async () => {
  const ads = await setup("advertiser", ["mcp:read", "mcp:landing:write"]);
  const refused = await ads.call("landing_pages_create_draft", { slug: "html-page", title: "x", product_id: "10001", sections: [{ type: "html", content_html: "<script>alert(1)</script>" }] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /owner atau admin/);
  const owner = await setup("owner", ["mcp:read", "mcp:landing:write"]);
  const ok = await owner.call("landing_pages_create_draft", { slug: "html-page", title: "x", product_id: "10001", sections: [{ type: "html", content_html: "<p>Halo</p>" }] });
  assert.equal(ok.isError, false, ok.text);
});

test("update a draft; a live page needs publish permission; duplicate is a draft", async () => {
  const { db, call } = await setup("advertiser", ["mcp:read", "mcp:landing:write"]);
  const created = await call("landing_pages_create_draft", { slug: "draft-a", title: "Draft A", product_id: "10001", sections });
  const updated = await call("landing_pages_update", { id: created.json.id, title: "Draft A2", sections: sections.slice(0, 1) });
  assert.equal(updated.isError, false, updated.text);
  assert.equal(updated.json.title, "Draft A2");
  assert.equal(updated.json.sections.length, 1);

  db.sqlite.exec(`UPDATE landing_pages SET is_active = 1 WHERE id = '${created.json.id}'`);
  const live = await call("landing_pages_update", { id: created.json.id, title: "Changed live" });
  assert.equal(live.isError, true);
  assert.match(live.text, /landing_pages_duplicate/);
  assert.equal(db.sqlite.prepare("SELECT title FROM landing_pages WHERE id = ?").get(created.json.id)?.title, "Draft A2");

  const copy = await call("landing_pages_duplicate", { id: created.json.id, slug: "draft-a-v2" });
  assert.equal(copy.isError, false, copy.text);
  assert.equal(copy.json.status, "draft");
  assert.equal(copy.json.slug, "draft-a-v2");
  assert.equal(copy.json.sections.length, 1);
});

test("publish and unpublish only with mcp:landing:publish", async () => {
  const { db, call } = await setup("owner", ["mcp:read", "mcp:landing:write", "mcp:landing:publish"]);
  const created = await call("landing_pages_create_draft", { slug: "go-live", title: "Go live", product_id: "10001", sections });
  const published = await call("landing_pages_publish", { id: created.json.id });
  assert.equal(published.isError, false, published.text);
  assert.equal(published.json.live_url, `${A}/go-live`);
  assert.equal(db.sqlite.prepare("SELECT is_active FROM landing_pages WHERE id = ?").get(created.json.id)?.is_active, 1);
  const edited = await call("landing_pages_update", { id: created.json.id, title: "Edited live" });
  assert.equal(edited.isError, false, "publish permission may edit a live page");
  const down = await call("landing_pages_unpublish", { id: created.json.id });
  assert.equal(down.json.status, "draft");
});

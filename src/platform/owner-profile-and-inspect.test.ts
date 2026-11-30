// Owner personal profile (owner-only edit in seller admin + platform console
// visibility) and platform_owner audited read-only store admin inspection.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { canAccessAdminRoute } from "../lib/auth.ts";
import { edgeCacheRequest } from "../lib/edge-cache.ts";
import { scheduleReceiverPerformanceRefresh } from "../lib/rts-scoring.ts";
import { ensureControlPlane } from "./control-plane.ts";
import { listTenants, runTenantAction, tenantDetail } from "./admin/tenants.ts";
import type { PlatformUser } from "./admin/session.ts";
import { consumeInspectHandoff, consumeSessionHandoff, issueHandoff } from "./handoff.ts";
import {
  INSPECT_COOKIE_NAME,
  INSPECT_SESSION_MS,
  inspectRefusal,
  resolveInspectSession,
  signInspectCookie,
  verifyInspectCookie,
} from "./inspect.ts";
import {
  formatOwnerBirthDate,
  ownerGenderLabel,
  readOwnerProfile,
  saveOwnerProfile,
  validateOwnerProfile,
} from "./owner-profile.ts";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";

const dir = new URL("./migrations/", import.meta.url);
const CHAIN = readdirSync(dir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));

const SECRET = "super-secret-platform-auth-key-32-chars-minimum";
const NOW = new Date("2026-11-30T12:00:00.000Z");

async function setupPlatform() {
  const db = createSqliteD1();
  await ensureControlPlane(db, CHAIN);
  db.sqlite
    .prepare(
      `INSERT INTO tenants (id, slug, store_name, owner_name, owner_email, owner_whatsapp, status, created_at)
       VALUES ('t_alpha', 'toko-alfa', 'Toko Alfa', 'Budi Santoso', 'budi@alfa.test', '6281234567890', 'active', ?)`,
    )
    .run(NOW.toISOString());
  db.sqlite
    .prepare(
      `INSERT INTO tenants (id, slug, store_name, owner_email, status, created_at)
       VALUES ('t_susp', 'toko-susp', 'Toko Suspended', 'susp@test.id', 'suspended', ?)`,
    )
    .run(NOW.toISOString());
  db.sqlite
    .prepare(
      `INSERT INTO tenant_hosts (host, tenant_id, kind, status, is_primary, created_at)
       VALUES ('toko-alfa.adsbook.my.id', 't_alpha', 'subdomain', 'active', 1, ?)`,
    )
    .run(NOW.toISOString());
  db.sqlite
    .prepare(
      `INSERT INTO platform_users (id, email, password_hash, totp_secret, role, created_at)
       VALUES ('pu_owner', 'owner@adsbook.id', 'hash', 'JBSWY3DPEHPK3PXP', 'platform_owner', ?),
              ('pu_support', 'cs@adsbook.id', 'hash', 'JBSWY3DPEHPK3PXP', 'platform_support', ?)`,
    )
    .run(NOW.toISOString(), NOW.toISOString());
  return db;
}

function setupTenantCredentialsDb() {
  const tenantDb = createSqliteD1();
  tenantDb.sqlite.exec(`
    CREATE TABLE admin_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT,
      email TEXT,
      role TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    INSERT INTO admin_credentials (username, display_name, email, role, password_hash, updated_at)
    VALUES ('budi@alfa.test', 'Budi Lama', 'budi@alfa.test', 'owner', 'hash', '2026-11-01T00:00:00.000Z');
  `);
  return tenantDb;
}

test("owner personal profile validation enforces names, dates, gender, Indonesian WhatsApp, and city", () => {
  const ok = validateOwnerProfile(
    {
      first_name: "  Ongki ",
      last_name: " Ardiansyah  ",
      gender: "male",
      birth_place: "Surabaya",
      birth_date: "1994-05-12",
      whatsapp: "0812-3456-7890",
      city: "Kota Surabaya",
    },
    NOW,
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.value, {
      firstName: "Ongki",
      lastName: "Ardiansyah",
      fullName: "Ongki Ardiansyah",
      gender: "male",
      birthPlace: "Surabaya",
      birthDate: "1994-05-12",
      whatsapp: "6281234567890",
      city: "Kota Surabaya",
    });
  }

  assert.equal(validateOwnerProfile({ first_name: "A" }, NOW).ok, false, "first_name < 2 chars rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", gender: "other" }, NOW).ok, false, "invalid gender rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", birth_date: "2000-02-30" }, NOW).ok, false, "nonexistent calendar date rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", birth_date: "1919-12-31" }, NOW).ok, false, "before 1920 rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", birth_date: "2018-01-01" }, NOW).ok, false, "under 13 years rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", birth_date: "2030-01-01" }, NOW).ok, false, "future date rejected");
  assert.equal(validateOwnerProfile({ first_name: "Ongki", whatsapp: "0800123456" }, NOW).ok, false, "invalid Indonesian mobile rejected");

  assert.equal(ownerGenderLabel("male"), "Laki-laki");
  assert.equal(ownerGenderLabel("female"), "Perempuan");
  assert.equal(ownerGenderLabel(null), null);
  assert.match(formatOwnerBirthDate("1994-05-12") ?? "", /12 Mei 1994/);
});

test("owner personal profile reads legacy owner_name, saves to PLATFORM_DB, syncs display_name without rotating updated_at, and surfaces in console search/detail", async () => {
  const platformDb = await setupPlatform();
  const tenantDb = setupTenantCredentialsDb();

  // Before structured fields are saved, legacy `owner_name` splits cleanly.
  const initial = await readOwnerProfile(platformDb, "t_alpha");
  assert.ok(initial);
  assert.equal(initial.first_name, "Budi");
  assert.equal(initial.last_name, "Santoso");
  assert.equal(initial.email, "budi@alfa.test");

  const saved = await saveOwnerProfile(
    platformDb,
    tenantDb,
    "t_alpha",
    {
      first_name: "Ongki",
      last_name: "Ardiansyah",
      gender: "male",
      birth_place: "Malang",
      birth_date: "1993-08-17",
      whatsapp: "081398765432",
      city: "Surabaya",
    },
    NOW,
  );
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.profile.full_name, "Ongki Ardiansyah");
    assert.equal(saved.profile.whatsapp, "6281398765432");
    assert.equal(saved.profile.city, "Surabaya");
    assert.equal(saved.profile.birth_place, "Malang");
    assert.equal(saved.profile.birth_date, "1993-08-17");
  }

  // Tenant DO display_name updated, updated_at untouched (sessions survive!).
  const cred = tenantDb.sqlite
    .prepare("SELECT display_name, updated_at FROM admin_credentials WHERE role = 'owner'")
    .get() as { display_name: string; updated_at: string };
  assert.equal(cred.display_name, "Ongki Ardiansyah");
  assert.equal(cred.updated_at, "2026-11-01T00:00:00.000Z");

  // Searchable by city in `/platform/tenants`, visible in `/platform/tenants/[id]`.
  const byCity = await listTenants(platformDb, { search: "surabaya" }, NOW);
  assert.deepEqual(byCity.map((row) => row.id), ["t_alpha"]);
  assert.equal(byCity[0].owner_city, "Surabaya");

  const detail = await tenantDetail(platformDb, "t_alpha");
  assert.ok(detail);
  assert.equal(detail.tenant.owner_first_name, "Ongki");
  assert.equal(detail.tenant.owner_last_name, "Ardiansyah");
  assert.equal(detail.tenant.owner_gender, "male");
  assert.equal(detail.tenant.owner_birth_place, "Malang");
  assert.equal(detail.tenant.owner_birth_date, "1993-08-17");
  assert.equal(detail.tenant.owner_city, "Surabaya");
});

test("/api/admin/owner-profile is strictly owner-only in admin route RBAC", () => {
  assert.equal(canAccessAdminRoute("owner", "/api/admin/owner-profile"), true);
  assert.equal(canAccessAdminRoute("admin", "/api/admin/owner-profile"), false);
  assert.equal(canAccessAdminRoute("customer_service", "/api/admin/owner-profile"), false);
  assert.equal(canAccessAdminRoute("advertiser", "/api/admin/owner-profile"), false);
});

test("read-only inspect handoff: platform_owner only, mandatory reason, audited once, isolated from write login handoffs", async () => {
  const platformDb = await setupPlatform();
  const owner: PlatformUser = { id: "pu_owner", email: "owner@adsbook.id", role: "platform_owner" };
  const support: PlatformUser = { id: "pu_support", email: "cs@adsbook.id", role: "platform_support" };

  const deniedSupport = await runTenantAction(platformDb, support, "t_alpha", "inspect", { reason: "Cek kepatuhan produk" }, NOW);
  assert.equal(deniedSupport.ok, false);
  if (!deniedSupport.ok) assert.equal(deniedSupport.status, 403);

  const shortReason = await runTenantAction(platformDb, owner, "t_alpha", "inspect", { reason: "cek" }, NOW);
  assert.equal(shortReason.ok, false);
  if (!shortReason.ok) assert.equal(shortReason.status, 400);

  const suspendedStore = await runTenantAction(platformDb, owner, "t_susp", "inspect", { reason: "Cek toko suspended" }, NOW);
  assert.equal(suspendedStore.ok, false);
  if (!suspendedStore.ok) assert.equal(suspendedStore.status, 409);

  const issued = await runTenantAction(
    platformDb,
    owner,
    "t_alpha",
    "inspect",
    { reason: "Audit produk dan cek barang berbahaya", next: "/admin/products" },
    NOW,
  );
  assert.equal(issued.ok, true);
  if (!issued.ok || !issued.inspectHandoff) throw new Error("expected inspect handoff");
  assert.equal(issued.inspectHandoff.host, "toko-alfa.adsbook.my.id");
  assert.equal(issued.inspectHandoff.next, "/admin/products");

  // Audit event recorded with reason and operator id.
  const event = platformDb.sqlite
    .prepare("SELECT kind, actor, detail_json FROM tenant_events WHERE tenant_id = 't_alpha' ORDER BY id DESC LIMIT 1")
    .get() as { kind: string; actor: string; detail_json: string };
  assert.equal(event.kind, "platform_inspect_started");
  assert.equal(event.actor, "platform:pu_owner");
  assert.match(event.detail_json, /Audit produk dan cek barang berbahaya/);

  // Inspect token CANNOT be redeemed as a regular write session handoff!
  assert.equal(
    await consumeSessionHandoff(platformDb, issued.inspectHandoff.token, "toko-alfa.adsbook.my.id", NOW),
    null,
    "session handoff never accepts an inspect token",
  );
  // Wrong host refused.
  assert.equal(
    await consumeInspectHandoff(platformDb, issued.inspectHandoff.token, "toko-lain.adsbook.my.id", NOW),
    null,
  );
  // Correct host redeems once, replay fails.
  const redeemed = await consumeInspectHandoff(platformDb, issued.inspectHandoff.token, "toko-alfa.adsbook.my.id", NOW);
  assert.deepEqual(redeemed, {
    tenantId: "t_alpha",
    operatorId: "pu_owner",
    operatorEmail: "owner@adsbook.id",
  });
  assert.equal(
    await consumeInspectHandoff(platformDb, issued.inspectHandoff.token, "toko-alfa.adsbook.my.id", NOW),
    null,
    "single-use inspect handoff cannot be replayed",
  );

  // Regular login handoff CANNOT be redeemed via consumeInspectHandoff!
  const loginToken = await issueHandoff(platformDb, "t_alpha", "toko-alfa.adsbook.my.id", "login", NOW, {
    id: 1,
    username: "budi@alfa.test",
    updatedAt: "2026-11-01T00:00:00.000Z",
  });
  assert.equal(await consumeInspectHandoff(platformDb, loginToken, "toko-alfa.adsbook.my.id", NOW), null);
});

test("inspect cookie verification enforces binding, TTL, live platform_owner revocation, and default-deny refusal", async () => {
  const platformDb = await setupPlatform();
  const env = { PLATFORM_DB: platformDb, PLATFORM_AUTH_SECRET: SECRET };
  const tenant = { tenantId: "t_alpha", host: "toko-alfa.adsbook.my.id" };

  const { token } = await signInspectCookie(
    SECRET,
    { tenantId: "t_alpha", host: "toko-alfa.adsbook.my.id", operatorId: "pu_owner", operatorEmail: "owner@adsbook.id" },
    NOW,
  );
  const reqWithCookie = (cookie = `${INSPECT_COOKIE_NAME}=${encodeURIComponent(token)}`) =>
    new Request("https://toko-alfa.adsbook.my.id/admin/products", { headers: { cookie } });

  // Valid inspect session resolves.
  const resolved = await resolveInspectSession(env, reqWithCookie(), tenant, NOW);
  assert.ok(resolved);
  assert.equal(resolved.readOnly, true);
  assert.equal(resolved.operatorEmail, "owner@adsbook.id");

  // Tampered cookie or wrong secret fails.
  assert.equal(await verifyInspectCookie("another-secret-that-is-32-chars-long!!", token, NOW), null);
  assert.equal(await verifyInspectCookie(SECRET, `${token}x`, NOW), null);

  // Expired after 30 minutes fails.
  const expiredAt = new Date(NOW.getTime() + INSPECT_SESSION_MS + 1000);
  assert.equal(await resolveInspectSession(env, reqWithCookie(), tenant, expiredAt), null);

  // Cross-tenant or wrong-host fails.
  assert.equal(await resolveInspectSession(env, reqWithCookie(), { tenantId: "t_other", host: "toko-alfa.adsbook.my.id" }, NOW), null);
  assert.equal(await resolveInspectSession(env, reqWithCookie(), { tenantId: "t_alpha", host: "other.adsbook.my.id" }, NOW), null);

  // Edge cache is bypassed whenever inspect cookie is present.
  assert.equal(
    edgeCacheRequest(
      new Request("https://toko-alfa.adsbook.my.id/", { headers: { cookie: `${INSPECT_COOKIE_NAME}=${token}` } }),
      new URL("https://toko-alfa.adsbook.my.id/"),
      { tenantId: "t_alpha", cacheVersion: 1 },
    ),
    null,
  );

  // Demoting or disabling the platform_owner IMMEDIATELY revokes the inspect cookie.
  platformDb.sqlite.prepare("UPDATE platform_users SET role = 'platform_support' WHERE id = 'pu_owner'").run();
  assert.equal(await resolveInspectSession(env, reqWithCookie(), tenant, NOW), null, "demoted user immediately revoked");

  platformDb.sqlite.prepare("UPDATE platform_users SET role = 'platform_owner', disabled_at = ? WHERE id = 'pu_owner'").run(NOW.toISOString());
  assert.equal(await resolveInspectSession(env, reqWithCookie(), tenant, NOW), null, "disabled user immediately revoked");

  // Default-deny refusal covers all non-safe verbs, side-effecting GETs, provider reads, and bulk CSV PII exports.
  for (const [method, path] of [
    ["POST", "/api/admin/products"],
    ["PUT", "/api/admin/owner-profile"],
    ["PATCH", "/api/admin/orders/1"],
    ["DELETE", "/api/admin/products/1"],
    ["MKCOL", "/api/admin/products"],
    ["POST", "/api/submit-order"],
    ["POST", "/api/v1/checkout"],
    ["GET", "/api/locations"],
    ["GET", "/api/shipping-rates"],
    ["GET", "/api/payment-methods"],
    ["GET", "/api/admin/check/resi"],
    ["GET", "/api/admin/ongkir"],
    ["GET", "/api/admin/orders/export"],
    ["GET", "/api/admin/domains/toko.example.com"],
  ]) {
    const refused = inspectRefusal(path, method);
    assert.ok(refused, `expected refusal for ${method} ${path}`);
    assert.equal(refused.status, 403);
    const json = (await refused.json()) as { code?: string };
    assert.equal(json.code, "READ_ONLY_INSPECT");
  }

  // Allowed read paths (including root /api/admin/domains list and pure-local /api/admin/payment-methods) + logout + handoff pass cleanly.
  for (const [method, path] of [
    ["GET", "/admin/dashboard"],
    ["GET", "/admin/products"],
    ["GET", "/admin/profile"],
    ["GET", "/api/admin/products"],
    ["GET", "/api/admin/owner-profile"],
    ["GET", "/api/admin/domains"],
    ["GET", "/api/admin/payment-methods"],
    ["GET", "/api/admin/billing"],
    ["GET", "/"],
    ["HEAD", "/admin/products"],
    ["POST", "/api/admin/logout"],
    ["POST", "/api/handoff"],
  ]) {
    assert.equal(inspectRefusal(path, method), null, `expected allowed for ${method} ${path}`);
  }

  // Background Mengantar RTS refresh is skipped completely during read-only inspection.
  let touched = false;
  const fakeDb = {
    prepare() {
      touched = true;
      throw new Error("must not query DB during read-only inspection");
    },
  } as unknown as D1Database;
  scheduleReceiverPerformanceRefresh(fakeDb, "INV-1", "6281234567890", {
    admin: { username: "owner@adsbook.id", role: "owner", mustChangePassword: false, readOnly: true },
  } as App.Locals);
  assert.equal(touched, false, "read-only inspect never schedules Mengantar RTS backfill");
});

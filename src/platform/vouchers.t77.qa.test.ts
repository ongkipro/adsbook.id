/**
 * QA (T-77, BILL-8 "Claim at payment"): adversarial checks written from the
 * requirement, on the same harness as `vouchers.test.ts` (the real control-plane
 * chain on createSqliteD1, the real route `POST /api/admin/billing/voucher`,
 * the real `createInvoice` with a stub provider).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createSqliteD1, type SqliteD1 } from "./testing/sqlite-d1.ts";

const platformDir = new URL("./migrations/", import.meta.url);
const PLATFORM_CHAIN = readdirSync(platformDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, platformDir), "utf8") }));
void registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./bundled-migrations.ts" && /src\/platform\//.test(context.parentURL ?? "")) return { url: "stub:platform-chain", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:platform-chain") return { format: "module", source: `export const PLATFORM_MIGRATIONS = ${JSON.stringify(PLATFORM_CHAIN)};`, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { ensureControlPlane } = await import("./control-plane.ts");
const { createVoucher, disableVoucher, VOUCHER_UNAVAILABLE_MESSAGE } = await import("./vouchers.ts");
const { createInvoice } = await import("./billing.ts");
const claimRoute = await import("../pages/api/admin/billing/voucher.ts");

const OWNER = { id: "pu-owner", email: "owner@adsbook.test", role: "platform_owner" as const };
const RAIL = { PLATFORM_AUTOLARIS_API_KEY: "platform-key", PLATFORM_AUTOLARIS_BASE_URL: "https://autolaris.test" };
const autolaris = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/h2h/list_payment")) return Response.json({ rc: "00", data: [{ channel_code: "VABCA", name: "BCA", admin: "4000", tipe_admin: "fix" }] });
  const body = JSON.parse(String(init?.body)) as { amount: string };
  return Response.json({ rc: "00", ket: "Sukses", data: { trx_id: `trx-${crypto.randomUUID()}`, virtual_account: "8779611150001393", qr: "", url: "", amount: Number(body.amount), admin: 4000, total: Number(body.amount) + 4000 } });
}) as typeof fetch;
const buyer = { name: "Toko", email: "a@x.test", phone: "081234567890" };

/** D1's wording for a trigger abort (see vouchers.test.ts). */
function d1Errors(db: SqliteD1): SqliteD1 {
  const batch = db.batch.bind(db);
  db.batch = (async (statements: D1PreparedStatement[]) => {
    try {
      return await batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(/voucher_unavailable/.test(message) ? `D1_ERROR: ${message}: SQLITE_CONSTRAINT` : message);
    }
  }) as typeof db.batch;
  return db;
}

async function qa() {
  const db = d1Errors(createSqliteD1());
  await ensureControlPlane(db, PLATFORM_CHAIN);
  const count = (sql: string, ...args: (string | number)[]) => Number((db.sqlite.prepare(sql).get(...args) as { n: number }).n);
  const voucher = async (input: Record<string, unknown>) => {
    const created = await createVoucher(db, OWNER, { kind: "percent", value: 50, maxRedemptions: 5, ...input }, new Date());
    assert.ok(created.ok, created.ok ? "" : created.error);
    return created.ok ? created.value!.id : "";
  };
  const store = (id: string, endsAt?: string) =>
    db.sqlite
      .prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at, subscription_ends_at) VALUES (?, ?, ?, 'active', '2026-12-01', ?)")
      .run(id, `slug-${id}`, `${id}@x.test`, endsAt ?? null);
  let ip = 0;
  /** `raw` is sent as the body text as is (for bodies JSON.stringify would not produce). */
  const claim = async (tenantId: string, body: unknown, over: { ip?: string; raw?: string; role?: string } = {}) => {
    const request = new Request(`https://slug-${tenantId}.adsbook.my.id/api/admin/billing/voucher`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": over.ip ?? `192.0.2.${(ip += 1) % 250}` },
      body: over.raw ?? JSON.stringify(body),
    });
    const locals = {
      runtimeEnv: { PLATFORM_DB: db },
      tenantContext: { tenantId, isDemo: false, slug: `slug-${tenantId}` },
      admin: { role: over.role ?? "owner", username: `owner-${tenantId}`, mustChangePassword: false, readOnly: false },
    };
    const response = await claimRoute.POST({ request, locals } as never);
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const redemptions = (tenantId?: string) =>
    tenantId ? count("SELECT COUNT(*) AS n FROM voucher_redemptions WHERE tenant_id = ?", tenantId) : count("SELECT COUNT(*) AS n FROM voucher_redemptions");
  const events = () => count("SELECT COUNT(*) AS n FROM tenant_events WHERE kind = 'voucher_applied'");
  const invoice = async (tenantId: string, cycle: string, now = new Date()) => {
    const created = await createInvoice(db, RAIL, { tenantId, cycle, channel: "VABCA", customer: buyer }, now, autolaris);
    assert.ok(created.ok, created.ok ? "" : created.error);
    return created.ok ? created.value : null!;
  };
  return { db, count, voucher, store, claim, redemptions, events, invoice };
}

test("QA T-77 body: every tenant-id spelling in the body for another store is ignored", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50" });
  h.store("t-a");
  h.store("t-b");
  const answer = await h.claim("t-a", { code: "LAUNCH50", tenantId: "t-b", tenant_id: "t-b", tenant: "t-b", storeId: "t-b", slug: "slug-t-b" });
  assert.equal(answer.status, 200);
  assert.equal(h.redemptions("t-a"), 1);
  assert.equal(h.redemptions("t-b"), 0);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenant_events WHERE tenant_id = 't-b'"), 0);
});

test("QA T-77 body: not an object, no code, not JSON, a huge string: refused with the one message, nothing written", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50" });
  const cases: { label: string; body?: unknown; raw?: string }[] = [
    { label: "a JSON string", body: "LAUNCH50" },
    { label: "a JSON array", body: ["LAUNCH50"] },
    { label: "JSON null", body: null },
    { label: "a number", body: 42 },
    { label: "an empty object", body: {} },
    { label: "code is an object", body: { code: { toString: "LAUNCH50" } } },
    { label: "code is an array", body: { code: ["LAUNCH50"] } },
    { label: "code is a boolean", body: { code: true } },
    { label: "not JSON", raw: "code=LAUNCH50" },
    { label: "empty body", raw: "" },
    { label: "a 1 MB code", body: { code: "A".repeat(1_000_000) } },
    { label: "a 1 MB body with a valid code beside it", body: { code: "LAUNCH50x", pad: "x".repeat(1_000_000) } },
  ];
  let n = 0;
  for (const entry of cases) {
    // One store per case: eleven attempts on one store would meet the store's rate limit.
    const id = `t-b${(n += 1)}`;
    h.store(id);
    const answer = await h.claim(id, entry.body, { raw: entry.raw });
    assert.equal(answer.status, 422, entry.label);
    assert.equal(answer.body.error, VOUCHER_UNAVAILABLE_MESSAGE, entry.label);
  }
  assert.equal(h.redemptions(), 0);
  assert.equal(h.events(), 0);
});

test("QA T-77 code shape: lower case and outer spaces apply; inner spaces and look-alike letters are refused", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50", maxRedemptions: 50 });
  const refused = [
    "LAUNCH 50",
    "LAUNCH​50", // zero-width space
    "LАUNCH50", // Cyrillic A
    "ＬＡＵＮＣＨ５０", // full-width LAUNCH50
    "LAUNCH5O", // letter O for zero
    "LAUNCH50\u0000",
    "laſnch50", // long s, upper-cases into ASCII S
    "LAUNCH_50",
  ];
  let n = 0;
  for (const code of refused) {
    const id = `t-r${(n += 1)}`;
    h.store(id);
    const answer = await h.claim(id, { code });
    assert.equal(answer.status, 422, JSON.stringify(code));
    assert.equal(answer.body.error, VOUCHER_UNAVAILABLE_MESSAGE);
  }
  assert.equal(h.redemptions(), 0);
  for (const code of ["launch50", "  LaUnCh50  ", "\tlaunch50\n"]) {
    const id = `t-ok${(n += 1)}`;
    h.store(id);
    const answer = await h.claim(id, { code });
    assert.equal(answer.status, 200, JSON.stringify(code));
    assert.equal(answer.body.data.voucher.code, "LAUNCH50");
  }
  assert.equal(h.events(), 3);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenant_events WHERE kind = 'voucher_applied' AND json_extract(detail_json, '$.code') = 'LAUNCH50'"), 3, "the event stores the normalised code");
});

test("QA T-77 a pending full-price instruction created before the claim keeps its price; the next instruction is discounted and withdraws it", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50" });
  h.store("t-a");
  const before = await h.invoice("t-a", "1m");
  assert.deepEqual([before.amount_idr, before.list_amount_idr, before.voucher_redemption_id], [149_000, null, null]);
  assert.equal((await h.claim("t-a", { code: "LAUNCH50" })).status, 200);
  const kept = h.db.sqlite.prepare("SELECT amount_idr, vat_idr, total_idr, list_amount_idr, discount_idr, voucher_redemption_id, status FROM subscription_invoices WHERE id = ?").get(before.id) as Record<string, unknown>;
  assert.deepEqual({ ...kept }, { amount_idr: 149_000, vat_idr: before.vat_idr, total_idr: before.total_idr, list_amount_idr: null, discount_idr: null, voucher_redemption_id: null, status: "pending" }, "the claim does not touch the earlier instruction");
  const after = await h.invoice("t-a", "1m");
  assert.deepEqual([after.amount_idr, after.list_amount_idr, after.discount_idr], [74_500, 149_000, 74_500]);
  assert.equal(after.total_idr, after.amount_idr + after.vat_idr, "total = net + PPN on the net");
  assert.equal((h.db.sqlite.prepare("SELECT status FROM subscription_invoices WHERE id = ?").get(before.id) as { status: string }).status, "cancelled");
});

test("QA T-77 a claim, then an instruction for an ineligible cycle: full price, the voucher stays open for an eligible one", async () => {
  const h = await qa();
  await h.voucher({ code: "ONLY12", cycles: ["12m"] });
  h.store("t-a");
  const answer = await h.claim("t-a", { code: "ONLY12" });
  assert.equal(answer.status, 200);
  const cycles = answer.body.data.cycles as { code: string; listAmount: number | null; amount: number; vat: number; total: number }[];
  for (const cycle of cycles) {
    if (cycle.code === "12m") assert.deepEqual([cycle.listAmount, cycle.amount, cycle.total], [1_490_000, 745_000, 745_000 + cycle.vat]);
    else assert.equal(cycle.listAmount, null, `${cycle.code} is not covered`);
  }
  const ineligible = await h.invoice("t-a", "3m");
  assert.deepEqual([ineligible.amount_idr, ineligible.list_amount_idr, ineligible.voucher_redemption_id], [399_000, null, null]);
  const eligible = await h.invoice("t-a", "12m");
  assert.deepEqual([eligible.amount_idr, eligible.list_amount_idr], [745_000, 1_490_000]);
});

test("QA T-77 disabling the code or passing its claim_until after the claim does not close the redemption", async () => {
  const h = await qa();
  const id = await h.voucher({ code: "LAUNCH50" });
  h.store("t-a");
  assert.equal((await h.claim("t-a", { code: "LAUNCH50" })).status, 200);
  assert.ok((await disableVoucher(h.db, OWNER, id, new Date())).ok);
  assert.equal((await h.invoice("t-a", "1m")).amount_idr, 74_500);
});

test("QA T-77 the 30-day window starts at the payment claim: day 29 discounted, day 31 full price, and the store still cannot claim again", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50", maxRedemptions: 10 });
  await h.voucher({ code: "OTHER", maxRedemptions: 10 });
  h.store("t-a");
  assert.equal((await h.claim("t-a", { code: "LAUNCH50" })).status, 200);
  const claimedAt = Date.parse((h.db.sqlite.prepare("SELECT claimed_at FROM voucher_redemptions WHERE tenant_id = 't-a'").get() as { claimed_at: string }).claimed_at);
  const day = 86_400_000;
  assert.equal((await h.invoice("t-a", "1m", new Date(claimedAt + 29 * day))).amount_idr, 74_500);
  assert.equal((await h.invoice("t-a", "1m", new Date(claimedAt + 31 * day))).amount_idr, 149_000, "lapsed");
  assert.equal((await h.claim("t-a", { code: "OTHER" })).status, 409, "a lapsed payment claim still counts");
});

test("QA T-77 an expired store claims and its next instruction is discounted", async () => {
  const h = await qa();
  await h.voucher({ code: "LAUNCH50" });
  h.store("t-x", "2026-01-01T00:00:00.000Z");
  const answer = await h.claim("t-x", { code: "LAUNCH50" });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.data.state, "expired");
  assert.equal((await h.invoice("t-x", "1m")).amount_idr, 74_500);
});

test("QA T-77 a code whose claim_until is exactly now is refused", async () => {
  const h = await qa();
  await h.voucher({ code: "EDGE" });
  h.store("t-a");
  h.db.sqlite.exec(`UPDATE signup_vouchers SET claim_until = '${new Date(Date.now() - 1).toISOString()}' WHERE code = 'EDGE'`);
  assert.equal((await h.claim("t-a", { code: "EDGE" })).status, 422);
  assert.equal(h.redemptions(), 0);
});

test("QA T-77 rate limit: applied attempts count; the 11th answers rate-limited before already-has-voucher; a new hour window opens again", async () => {
  const realNow = Date.now;
  const hour = 3_600_000;
  const windowStart = Math.floor(realNow() / hour) * hour;
  try {
    const h = await qa();
    await h.voucher({ code: "GOOD", maxRedemptions: 50 });
    h.store("t-a");
    Date.now = () => windowStart + 1;
    assert.equal((await h.claim("t-a", { code: "GOOD" })).status, 200, "attempt 1 applies");
    for (let index = 2; index <= 10; index += 1) assert.equal((await h.claim("t-a", { code: "GOOD" })).status, 409, `attempt ${index}`);
    Date.now = () => windowStart + hour - 1; // last millisecond of the window
    const eleventh = await h.claim("t-a", { code: "GOOD" });
    assert.equal(eleventh.status, 429, "the 11th in the hour, even though the store already holds a voucher");
    assert.equal(eleventh.body.code, "RATE_LIMITED");
    Date.now = () => windowStart + hour; // first millisecond of the next window
    assert.equal((await h.claim("t-a", { code: "GOOD" })).status, 409, "a new window counts afresh");
    assert.equal(h.redemptions("t-a"), 1);
    assert.equal(h.events(), 1);
  } finally {
    Date.now = realNow;
  }
});

test("QA T-77 rate limit per IP: refused attempts from other stores' rate-limited path write no redemption and no event", async () => {
  const realNow = Date.now;
  const hour = 3_600_000;
  Date.now = () => Math.floor(realNow() / hour) * hour + 5;
  try {
    const h = await qa();
    await h.voucher({ code: "GOOD", maxRedemptions: 50 });
    for (let index = 0; index < 10; index += 1) {
      h.store(`t-${index}`);
      assert.equal((await h.claim(`t-${index}`, { code: "GOOD" }, { ip: "203.0.113.50" })).status, 200, `store ${index} applies`);
    }
    h.store("t-11");
    assert.equal((await h.claim("t-11", { code: "GOOD" }, { ip: "203.0.113.50" })).status, 429);
    assert.equal(h.redemptions("t-11"), 0);
    assert.equal(h.events(), 10);
    assert.equal((await h.claim("t-11", { code: "GOOD" }, { ip: "203.0.113.51" })).status, 200, "another IP is its own bucket");
  } finally {
    Date.now = realNow;
  }
});

test("QA T-77 roles: a forbidden role spends no rate-limit attempt", async () => {
  const h = await qa();
  await h.voucher({ code: "GOOD" });
  h.store("t-a");
  for (let index = 0; index < 12; index += 1) assert.equal((await h.claim("t-a", { code: "GOOD" }, { role: "advertiser" })).status, 403);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM rate_limits"), 0);
  assert.equal((await h.claim("t-a", { code: "GOOD" })).status, 200);
});

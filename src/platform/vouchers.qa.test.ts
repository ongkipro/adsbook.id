/**
 * QA (T-72 / BILL-8): adversarial checks on top of vouchers.test.ts and
 * billing.test.ts — code normalisation edges, claim_until and 30-day
 * boundaries, the Rp10.000 floor, cycle eligibility, a voucher disabled or
 * expired between the pre-check and the reservation batch, a code-less signup
 * beside a full voucher, and pre-migration invoice rows. Same harness: the
 * real control-plane chain on createSqliteD1 and the real `signup()`.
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
    if (specifier === "./bundled-migrations.ts" && /src\/platform\//.test(context.parentURL ?? "")) return { url: "stub:platform-chain-qa", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:platform-chain-qa") return { format: "module", source: `export const PLATFORM_MIGRATIONS = ${JSON.stringify(PLATFORM_CHAIN)};`, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { ensureControlPlane } = await import("./control-plane.ts");
const { signup, requestSignupEmailCode } = await import("./signup.ts");
const { createVoucher, disableVoucher, normaliseVoucherCode, VOUCHER_UNAVAILABLE_MESSAGE } = await import("./vouchers.ts");
const { createInvoice, settleInvoice, openVoucher, vatIdr, listInvoices } = await import("./billing.ts");
const billingRoute = await import("../pages/api/admin/billing/index.ts");

const SECRET = "platform-auth-secret-for-tests-0123456789";
const T0 = Date.parse("2026-12-10T03:00:00.000Z");
const DAY = 86_400_000;
const OWNER = { id: "pu-owner", email: "owner@adsbook.test", role: "platform_owner" as const };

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

async function harness() {
  const db = d1Errors(createSqliteD1());
  await ensureControlPlane(db, PLATFORM_CHAIN);
  const mails: { to: string; text: string }[] = [];
  const opened: string[] = [];
  const env: Record<string, unknown> = {
    PLATFORM_DB: db,
    PLATFORM_AUTH_SECRET: SECRET,
    TENANT_STORE: { getByName(id: string) { opened.push(id); throw new Error("stub store"); } },
  };
  let clock = T0;
  const now = () => new Date(clock);
  const deps = { now, verifyTurnstile: async () => true, emailTransport: async (m: { to: string; text: string }) => (mails.push(m), { messageId: "m" }) };
  let ip = 0;
  const start = async (email: string) => {
    const issued = await requestSignupEmailCode(env, { email, turnstileToken: "ok" }, `198.51.100.${(ip += 1)}`, deps);
    assert.equal(issued.status, 200);
    const code = mails.filter((mail) => mail.to === email).at(-1)!.text.match(/^(\d{8})$/m)![1];
    return { challengeId: issued.status === 200 ? issued.challengeId : "", code };
  };
  const finish = (email: string, proof: { challengeId: string; code: string }, voucher: unknown, slug: string, over: Record<string, unknown> = {}) =>
    signup(env, { storeName: "Toko QA", slug, email, password: "kata-sandi-panjang-1", terms: true, turnstileToken: "ok", challengeId: proof.challengeId, emailCode: proof.code, voucher }, `203.0.113.${(ip += 1)}`, { ...deps, ...over });
  const count = (sql: string, ...args: (string | number)[]) => Number((db.sqlite.prepare(sql).get(...args) as { n: number }).n);
  const challengeState = () => (db.sqlite.prepare("SELECT state FROM signup_email_challenges ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { state: string }).state;
  const voucher = async (input: Record<string, unknown>) => {
    const created = await createVoucher(db, OWNER, { kind: "percent", value: 50, maxRedemptions: 5, ...input }, now());
    assert.ok(created.ok, created.ok ? "" : created.error);
    return created.ok ? created.value!.id : "";
  };
  /** Run `hook` once, right after the signup's voucher pre-check query returns. */
  const afterPrecheck = (hook: () => void) => {
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!/FROM signup_vouchers v\s+WHERE v.code = \?/.test(sql)) return statement;
      const bind = statement.bind.bind(statement);
      return Object.assign(statement, {
        bind: (...values: unknown[]) => {
          const bound = bind(...values);
          const first = bound.first.bind(bound);
          return Object.assign(bound, { first: async (...a: unknown[]) => { const row = await (first as (...x: unknown[]) => Promise<unknown>)(...a); hook(); return row; } });
        },
      });
    }) as typeof db.prepare;
    return () => void (db.prepare = prepare);
  };
  return { db, env, opened, start, finish, count, challengeState, voucher, now, afterPrecheck, advance: (ms: number) => void (clock += ms) };
}

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const original = { error: console.error, warn: console.warn, info: console.info };
  console.error = console.warn = console.info = () => undefined;
  try {
    return await run();
  } finally {
    Object.assign(console, original);
  }
};
const refused = (result: { status: number; errors?: Record<string, string> }, label: string) => {
  assert.equal(result.status, 400, label);
  assert.deepEqual(result.errors, { voucher: VOUCHER_UNAVAILABLE_MESSAGE }, label);
};
/** A signup that reached provisioning (the stub store then fails it: 500, tenant purging). */
const reachedStore = (result: { status: number; errors?: Record<string, string> }, label: string) => {
  assert.equal(result.status, 500, `${label}: got ${JSON.stringify(result)}`);
};

// ── Normalisation ────────────────────────────────────────────────────────────

test("QA normalise: case, ASCII and Unicode whitespace, 4 and 32 chars; empty means no code", () => {
  assert.equal(normaliseVoucherCode("  launch50 "), "LAUNCH50");
  assert.equal(normaliseVoucherCode("LaUnCh-50"), "LAUNCH-50");
  assert.equal(normaliseVoucherCode(" launch50　\t\n"), "LAUNCH50", "NBSP / ideographic space trimmed");
  assert.equal(normaliseVoucherCode("abcd"), "ABCD", "exactly 4");
  assert.equal(normaliseVoucherCode("a".repeat(32)), "A".repeat(32), "exactly 32");
  assert.equal(normaliseVoucherCode("abc"), null, "3 chars");
  assert.equal(normaliseVoucherCode("a".repeat(33)), null, "33 chars");
  assert.equal(normaliseVoucherCode("LAUNCH 50"), null, "inner space");
  assert.equal(normaliseVoucherCode("LAUNCH_50"), null, "underscore");
  for (const none of [undefined, null, "", "   ", " "]) assert.equal(normaliseVoucherCode(none), undefined, JSON.stringify(none));
  for (const bad of [42, {}, ["LAUNCH50"], true]) assert.equal(normaliseVoucherCode(bad), null, JSON.stringify(bad));
});

test("QA normalise: Unicode look-alikes without an ASCII upper-case are refused", () => {
  assert.equal(normaliseVoucherCode("LАUNCH50"), null, "Cyrillic A");
  assert.equal(normaliseVoucherCode("ＬＡＵＮＣＨ５０"), null, "full-width LAUNCH50");
  assert.equal(normaliseVoucherCode("​LAUNCH50"), null, "zero-width space is not trimmed and not a code char");
  assert.equal(normaliseVoucherCode("LAUNCH–50"), null, "en dash is not a hyphen");
});

test("QA normalise: non-ASCII letters that upper-case INTO ASCII must not become a code (spec: A-Z 0-9 -)", () => {
  // String.prototype.toUpperCase maps U+017F (long s) to "S", U+0131 (dotless i) to "I" and "ß" to "SS".
  // The stored alphabet is A-Z 0-9 -; a code typed with these characters is not a code of that alphabet.
  assert.equal(normaliseVoucherCode("promoſ"), null, "long s -> 'PROMOS'");
  assert.equal(normaliseVoucherCode("gratıs"), null, "dotless i -> 'GRATIS'");
  assert.equal(normaliseVoucherCode("straße"), null, "sharp s -> 'STRASSE'");
});

// ── Signup ───────────────────────────────────────────────────────────────────

test("QA signup applied: codes of exactly 4 and 32 chars and a mixed-case code claim a redemption", async () => {
  const h = await harness();
  const long = "A1-".repeat(10) + "ZZ"; // 32
  assert.equal(long.length, 32);
  for (const code of ["ABCD", long, "MIX-CASE"]) await h.voucher({ code });
  const tries: [string, string][] = [["abcd", "abcd"], [long.toLowerCase(), "long"], ["  mIx-CaSe ", "mixed"]];
  for (const [input, label] of tries) {
    const email = `ok-${label}@contoh.example`;
    const proof = await h.start(email);
    reachedStore(await quiet(() => h.finish(email, proof, input, `toko-${label}`)), label);
  }
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 3);
});

test("QA signup no-code: a full voucher does not touch a signup without a code (empty, blank, null, absent)", async () => {
  const h = await harness();
  const id = await h.voucher({ code: "PENUH", maxRedemptions: 1 });
  h.db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-held', 'held', 'h@contoh.example', 'active', '2026-12-01')").run();
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr-h', ?, 't-held', '2026-12-01T00:00:00.000Z')").run(id);
  for (const [index, voucher] of [undefined, null, "", "   "].entries()) {
    const email = `nc${index}@contoh.example`;
    const proof = await h.start(email);
    reachedStore(await quiet(() => h.finish(email, proof, voucher, `nocode-${index}`)), `no-code ${JSON.stringify(voucher)}`);
  }
  assert.equal(h.opened.length, 4, "every code-less signup reached the store step");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 1, "no redemption row for a signup without a code");
});

test("QA signup claim_until boundary: exactly now is refused, one ms later than now is applied", async () => {
  const h = await harness();
  const nowIso = new Date(T0).toISOString();
  const later = new Date(T0 + 1).toISOString();
  h.db.sqlite.exec(`INSERT INTO signup_vouchers (id, code, kind, value, max_redemptions, claim_until, created_by, created_at) VALUES
    ('v-eq', 'TEPAT', 'percent', 10, 5, '${nowIso}', 'o', '2026-12-01'),
    ('v-gt', 'SEDETIK', 'percent', 10, 5, '${later}', 'o', '2026-12-01')`);
  const a = await h.start("eq@contoh.example");
  refused(await h.finish("eq@contoh.example", a, "tepat", "toko-eq"), "claim_until == now");
  assert.equal(h.challengeState(), "sent");
  const b = await h.start("gt@contoh.example");
  reachedStore(await quiet(() => h.finish("gt@contoh.example", b, "sedetik", "toko-gt")), "claim_until = now + 1ms");
});

test("QA signup race: a voucher disabled between the pre-check and the batch rolls back the whole reservation", async () => {
  const h = await harness();
  const id = await h.voucher({ code: "MATIKAN" });
  const proof = await h.start("d@contoh.example");
  const restore = h.afterPrecheck(() => void h.db.sqlite.prepare("UPDATE signup_vouchers SET disabled_at = ?, disabled_by = ? WHERE id = ?").run(h.now().toISOString(), OWNER.email, id));
  const result = await h.finish("d@contoh.example", proof, "MATIKAN", "toko-d");
  restore();
  refused(result, "disabled mid-flight");
  assert.equal(h.challengeState(), "sent", "challenge unconsumed");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants"), 0);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 0);
  // The same proof still works without the code.
  reachedStore(await quiet(() => h.finish("d@contoh.example", proof, "", "toko-d")), "retry without code");
});

test("QA signup race: claim_until passing between the pre-check and the batch rolls back the reservation", async () => {
  const h = await harness();
  h.db.sqlite.exec(`INSERT INTO signup_vouchers (id, code, kind, value, max_redemptions, claim_until, created_by, created_at) VALUES
    ('v-x', 'HAMPIR', 'percent', 10, 5, '${new Date(T0 + 500).toISOString()}', 'o', '2026-12-01')`);
  const proof = await h.start("x@contoh.example");
  const restore = h.afterPrecheck(() => h.advance(1000));
  const result = await h.finish("x@contoh.example", proof, "HAMPIR", "toko-x");
  restore();
  refused(result, "deadline passed mid-flight");
  assert.equal(h.challengeState(), "sent");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants"), 0);
});

test("QA trigger: direct inserts for a disabled, expired or full voucher abort with voucher_unavailable; one redemption per tenant", async () => {
  const h = await harness();
  h.db.sqlite.exec(`INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t1','a','a@x','active','2026-12-01'),('t2','b','b@x','active','2026-12-01');
    INSERT INTO signup_vouchers (id, code, kind, value, max_redemptions, claim_until, created_by, created_at, disabled_at) VALUES
    ('v-off','OFFX','percent',10,5,NULL,'o','2026-12-01','2026-12-02'),
    ('v-old','OLDX','percent',10,5,'2026-12-01T00:00:00.000Z','o','2026-11-01',NULL),
    ('v-one','ONEX','percent',10,1,NULL,'o','2026-12-01',NULL)`);
  const insert = (id: string, voucher: string, tenant: string) =>
    h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES (?, ?, ?, '2026-12-10T00:00:00.000Z')").run(id, voucher, tenant);
  assert.throws(() => insert("r1", "v-off", "t1"), /voucher_unavailable/);
  assert.throws(() => insert("r2", "v-old", "t1"), /voucher_unavailable/);
  insert("r3", "v-one", "t1");
  assert.throws(() => insert("r4", "v-one", "t2"), /voucher_unavailable/, "full");
  h.db.sqlite.exec("INSERT INTO signup_vouchers (id, code, kind, value, max_redemptions, created_by, created_at) VALUES ('v-many','MANY','percent',10,9,'o','2026-12-01')");
  assert.throws(() => insert("r5", "v-many", "t1"), /UNIQUE/, "one redemption per tenant");
});

// ── Create ───────────────────────────────────────────────────────────────────

test("QA create: boundaries of percent, fixed, floor and cycles; claim_until in WIB", async () => {
  const h = await harness();
  const create = (input: Record<string, unknown>) => createVoucher(h.db, OWNER, { maxRedemptions: 1, ...input }, h.now());
  assert.ok((await create({ code: "P90", kind: "percent", value: 90 })).ok === false, "3-char code refused");
  assert.ok((await create({ code: "PCT-90", kind: "percent", value: 90 })).ok, "90% leaves 14.900 on 1m");
  assert.ok((await create({ code: "PCT-1", kind: "percent", value: 1 })).ok);
  assert.ok((await create({ code: "FIX-100", kind: "fixed_idr", value: 100 })).ok);
  assert.ok((await create({ code: "YEAR-ONLY", kind: "fixed_idr", value: 1_480_000, cycles: ["12m"] })).ok, "12m left at exactly 10.000");
  assert.equal((await create({ code: "YEAR-ALL", kind: "fixed_idr", value: 1_480_000 })).ok, false, "all cycles: 1m/3m/6m under floor");
  assert.equal((await create({ code: "YEAR-1M", kind: "fixed_idr", value: 1_480_000, cycles: ["1m", "12m"] })).ok, false, "1m listed: refused");
  assert.equal((await create({ code: "YEAR-1M-2", kind: "fixed_idr", value: 1_480_100, cycles: ["12m"] })).ok, false, "12m 9.900: refused");
  assert.equal((await create({ code: "STR-CYC", kind: "percent", value: 10, cycles: "1m,12m" })).ok, true, "comma string accepted");
  assert.equal((await create({ code: "NEG", kind: "fixed_idr", value: -100 })).ok, false);
  assert.equal((await create({ code: "KIND", kind: "free_days", value: 10 })).ok, false);
  const past = await create({ code: "LALU", kind: "percent", value: 10, claimUntil: "2026-12-10T10:00" }); // == T0 in WIB
  assert.equal(past.ok, false, "claim_until == now refused at create");
  assert.ok((await create({ code: "WIB-1", kind: "percent", value: 10, claimUntil: "2026-12-31T23:59" })).ok);
  const row = h.db.sqlite.prepare("SELECT claim_until FROM signup_vouchers WHERE code = 'WIB-1'").get() as { claim_until: string };
  assert.equal(row.claim_until, "2026-12-31T16:59:00.000Z", "WIB entry stored as UTC");
  assert.equal((await create({ code: " pct-90 ", kind: "percent", value: 10 })).ok, false, "duplicate after trim + upper");
});

// ── Invoice ──────────────────────────────────────────────────────────────────

const ENV = { PLATFORM_AUTOLARIS_API_KEY: "k", PLATFORM_AUTOLARIS_BASE_URL: "https://autolaris.test", PLATFORM_AUTOLARIS_WEBHOOK_TOKEN: "hook" };
const customer = { name: "Toko A", email: "a@example.test", phone: "081234567890" };
const gateway = (() => {
  let n = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/h2h/list_payment")) return Response.json({ rc: "00", data: [{ channel_code: "VABCA", name: "BCA", admin: "4000", tipe_admin: "fix" }] });
    if (url.endsWith("/api/h2h/create_payment")) {
      const body = JSON.parse(String(init?.body));
      return Response.json({ rc: "00", ket: "Sukses", data: { trx_id: `trx-${(n += 1)}`, virtual_account: "877", qr: "", url: "", amount: Number(body.amount), admin: 4000, total: Number(body.amount) + 4000 } });
    }
    throw new Error(url);
  }) as typeof fetch;
})();

async function billingDb(voucher: { kind: string; value: number; cycles?: string | null }, claimedAt: string) {
  const db = createSqliteD1();
  await ensureControlPlane(db, PLATFORM_CHAIN);
  db.sqlite.exec("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'a@example.test', 'active', '2026-11-16')");
  db.sqlite.prepare("INSERT INTO signup_vouchers (id, code, kind, value, cycles, max_redemptions, created_by, created_at) VALUES ('v', 'QAQA', ?, ?, ?, 10, 'o', '2026-11-01')").run(voucher.kind, voucher.value, voucher.cycles ?? null);
  db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr', 'v', 't-a', ?)").run(claimedAt);
  const invoice = async (cycle: "1m" | "3m" | "6m" | "12m", at: Date) => {
    const created = await createInvoice(db, ENV, { tenantId: "t-a", cycle, channel: "VABCA", customer }, at, gateway);
    assert.ok(created.ok, created.ok ? "" : created.error);
    return created.ok ? created.value : null!;
  };
  return { db, invoice };
}

const NOW = new Date("2026-11-20T03:00:00.000Z");

test("QA invoice: a fixed discount leaving exactly Rp10.000 bills 10.000 + PPN on 10.000", async () => {
  const { invoice } = await billingDb({ kind: "fixed_idr", value: 139_000 }, new Date(NOW.getTime() - DAY).toISOString());
  const row = await invoice("1m", NOW);
  assert.deepEqual([row.amount_idr, row.list_amount_idr, row.discount_idr, row.vat_idr], [10_000, 149_000, 139_000, vatIdr(10_000)]);
  assert.equal(vatIdr(10_000), 1_100);
});

test("QA invoice: 12m-only voucher — 1m is full price and leaves the redemption open; 12m is discounted afterwards", async () => {
  const { db, invoice } = await billingDb({ kind: "fixed_idr", value: 1_480_000, cycles: "12m" }, new Date(NOW.getTime() - DAY).toISOString());
  const monthly = await invoice("1m", NOW);
  assert.deepEqual([monthly.amount_idr, monthly.list_amount_idr, monthly.voucher_redemption_id], [149_000, null, null], "ineligible cycle: full price");
  assert.equal(await settleInvoice(db, monthly.id, "advice", NOW), "credited");
  assert.ok(await openVoucher(db, "t-a", NOW), "a full-price invoice does not use the redemption");
  const yearly = await invoice("12m", new Date(NOW.getTime() + 60_000));
  assert.deepEqual([yearly.amount_idr, yearly.list_amount_idr, yearly.discount_idr], [10_000, 1_490_000, 1_480_000]);
  assert.equal(await settleInvoice(db, yearly.id, "advice", new Date(NOW.getTime() + 120_000)), "credited");
  assert.equal(await openVoucher(db, "t-a", NOW), null, "used now");
  const next = await invoice("12m", new Date(NOW.getTime() + 180_000));
  assert.equal(next.amount_idr, 1_490_000, "used redemption: full price");
});

test("QA invoice: 30-day boundary to the millisecond; a day-29 instruction paid on day 31 keeps its discount and credits", async () => {
  const claimed = NOW.getTime() - 30 * DAY;
  const atEdge = await billingDb({ kind: "percent", value: 50 }, new Date(claimed).toISOString());
  assert.equal((await atEdge.invoice("1m", NOW)).amount_idr, 149_000, "now == claimed_at + 30d: lapsed");
  const justIn = await billingDb({ kind: "percent", value: 50 }, new Date(claimed + 1).toISOString());
  assert.equal((await justIn.invoice("1m", NOW)).amount_idr, 74_500, "1 ms before day 30: open");

  const late = await billingDb({ kind: "percent", value: 50 }, new Date(NOW.getTime() - 29 * DAY).toISOString());
  const day29 = await late.invoice("1m", NOW);
  assert.equal(day29.amount_idr, 74_500);
  assert.equal(await settleInvoice(late.db, day29.id, "advice", new Date(NOW.getTime() + 2 * DAY)), "credited", "paid on day 31");
  const r = late.db.sqlite.prepare("SELECT invoice_id FROM voucher_redemptions WHERE id = 'vr'").get() as { invoice_id: string };
  assert.equal(r.invoice_id, day29.id);
});

test("QA invoice: a lapsed redemption is not shown on /admin/billing and every cycle is at list price", async () => {
  const { db } = await billingDb({ kind: "percent", value: 50 }, new Date(Date.now() - 31 * DAY).toISOString());
  const summary = await billingRoute.billingSummary(db, {}, "t-a");
  assert.equal(summary.voucher, null);
  assert.ok(summary.cycles.every((cycle) => cycle.listAmount === null));
});

test("QA invoice: a pre-migration row (NULL columns) lists and renders in the billing view as an undiscounted invoice", async () => {
  const db = createSqliteD1();
  await ensureControlPlane(db, PLATFORM_CHAIN);
  db.sqlite.exec(`INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'a@x', 'active', '2026-11-01');
    INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at)
    VALUES ('inv-old', 'ADB-OLD', 't-a', '1m', 30, 149000, 0, 153000, 'VABCA', 'paid', '2026-11-02', '2026-11-01', '2026-11-01')`);
  const [row] = await listInvoices(db, "t-a");
  assert.deepEqual([row.list_amount_idr, row.discount_idr, row.voucher_redemption_id], [null, null, null]);
  const view = billingRoute.invoiceView(row);
  assert.equal(view.amount, 149_000);
  assert.equal(view.listAmount, null);
  assert.equal(view.discount, null);
  assert.equal(await settleInvoice(db, "inv-old", "advice", NOW), "already-paid", "an old paid row is not held");
});

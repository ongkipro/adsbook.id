/**
 * BILL-8 / PR-45 (T-72): signup vouchers end to end on the real control-plane
 * chain (createSqliteD1) with the real `signup()`, the real mailbox gate and a
 * stub tenant store, plus the voucher API's roles, the create rules, the MRR
 * at list price and the PDF of a discounted invoice.
 *
 * The stub store refuses to open, so a signup that reaches provisioning ends
 * `purging` (the signup cleanup batch): the "applied" checks read the
 * redemption at the `reserve` checkpoint, while the tenant still holds it.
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
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./bundled-migrations.ts" && /src\/platform\//.test(context.parentURL ?? "")) return { url: "stub:platform-chain", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:platform-chain") return { format: "module", source: `export const PLATFORM_MIGRATIONS = ${JSON.stringify(PLATFORM_CHAIN)};`, shortCircuit: true };
    return nextLoad(url, context);
  },
});
void hooks;

const { ensureControlPlane } = await import("./control-plane.ts");
const { signup, requestSignupEmailCode } = await import("./signup.ts");
const { createVoucher, disableVoucher, listVouchers, VOUCHER_UNAVAILABLE_MESSAGE } = await import("./vouchers.ts");
const { runPurges } = await import("./purge.ts");
const { overviewKpis, invoiceTotals } = await import("./admin/metrics.ts");
const vouchersRoute = await import("../pages/api/platform/vouchers/index.ts");
const voucherRoute = await import("../pages/api/platform/vouchers/[id].ts");
const pdfRoute = await import("../pages/api/admin/billing/[id]/invoice.pdf.ts");

const SECRET = "platform-auth-secret-for-tests-0123456789";
const T0 = Date.parse("2026-12-10T03:00:00.000Z");
const OWNER = { id: "pu-owner", email: "owner@adsbook.test", role: "platform_owner" as const };
const SUPPORT = { id: "pu-support", email: "support@adsbook.test", role: "platform_support" as const };

type Mail = { to: string; text: string };

/**
 * D1's own error text for a trigger abort carries the SQLite constraint code
 * ("…: SQLITE_CONSTRAINT"); node:sqlite's does not. The wrapper gives the
 * batch D1's wording, so the signup catch is tested against what production sees.
 */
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
  const mails: Mail[] = [];
  const transport = async (message: Mail) => {
    mails.push(message);
    return { messageId: "memory" };
  };
  const opened: string[] = [];
  const env: Record<string, unknown> = {
    PLATFORM_DB: db,
    PLATFORM_AUTH_SECRET: SECRET,
    TENANT_STORE: { getByName(id: string) { opened.push(id); throw new Error("stub store"); } },
  };
  let clock = T0;
  const now = () => new Date(clock);
  let turnstile = true;
  const deps = { now, verifyTurnstile: async () => turnstile, emailTransport: transport };
  let ip = 0;
  /** A code for this address, then the final post with `voucher` (each from its own address unless `fromIp`). */
  const start = async (email: string) => {
    const issued = await requestSignupEmailCode(env, { email, turnstileToken: "ok" }, `198.51.100.${(ip += 1)}`, deps);
    assert.equal(issued.status, 200);
    const code = mails.filter((mail) => mail.to === email).at(-1)!.text.match(/^(\d{8})$/m)![1];
    return { challengeId: issued.status === 200 ? issued.challengeId : "", code };
  };
  const finish = (
    email: string,
    proof: { challengeId: string; code: string },
    voucher: unknown,
    slug: string,
    over: Record<string, unknown> = {},
    fromIp = `203.0.113.${(ip += 1)}`,
  ) =>
    signup(env, { storeName: "Toko Voucher", slug, email, password: "kata-sandi-panjang-1", terms: true, turnstileToken: "ok", challengeId: proof.challengeId, emailCode: proof.code, voucher }, fromIp, { ...deps, ...over });
  const count = (sql: string, ...args: (string | number)[]) => Number((db.sqlite.prepare(sql).get(...args) as { n: number }).n);
  /** The state of the newest challenge (each test asks right after its own code). */
  const challengeState = (_email: string) =>
    (db.sqlite.prepare("SELECT state FROM signup_email_challenges ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { state: string }).state;
  const voucher = async (input: Record<string, unknown>) => {
    const created = await createVoucher(db, OWNER, { kind: "percent", value: 50, maxRedemptions: 2, ...input }, now());
    assert.ok(created.ok, created.ok ? "" : created.error);
    return created.ok ? created.value!.id : "";
  };
  return {
    db, env, mails, opened, deps, start, finish, count, challengeState, voucher, now,
    advance: (ms: number) => void (clock += ms),
    setTurnstile: (value: boolean) => void (turnstile = value),
  };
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

const refusedOnVoucherField = (result: { status: number; errors?: Record<string, string> }) => {
  assert.equal(result.status, 400);
  assert.deepEqual(result.errors, { voucher: VOUCHER_UNAVAILABLE_MESSAGE }, "one message, on the voucher field");
};

test("(1) applied: a signup with a live code binds one redemption to the new tenant in the reservation", async () => {
  const h = await harness();
  const voucherId = await h.voucher({ code: "LAUNCH50" });
  const proof = await h.start("a@contoh.example");
  const atReserve: { mine: boolean; status: string }[] = [];
  await quiet(() =>
    h.finish("a@contoh.example", proof, "  launch50 ", "toko-a", {
      checkpoint: (step: string, tenantId: string) => {
        if (step !== "reserve") return;
        const row = h.db.sqlite.prepare("SELECT r.tenant_id AS tenant, t.status FROM voucher_redemptions r JOIN tenants t ON t.id = r.tenant_id WHERE r.voucher_id = ?").get(voucherId) as { tenant: string; status: string };
        atReserve.push({ mine: row.tenant === tenantId, status: row.status });
      },
    }),
  );
  assert.deepEqual(atReserve, [{ mine: true, status: "provisioning" }], "redemption written in the reservation, code normalised");
  assert.equal(h.challengeState("a@contoh.example"), "consumed");
  // No code: no redemption row, signup unchanged.
  const plain = await h.start("b@contoh.example");
  await quiet(() => h.finish("b@contoh.example", plain, "", "toko-b"));
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 1, "a signup without a code writes no redemption");
  assert.equal(h.opened.length, 2);
});

test("(1) refused: unknown, disabled, past claim_until, full and malformed all answer one voucher field error, no tenant, challenge still sent", async () => {
  const h = await harness();
  await h.voucher({ code: "MATI", maxRedemptions: 5 });
  const disabledId = h.db.sqlite.prepare("SELECT id FROM signup_vouchers WHERE code = 'MATI'").get() as { id: string };
  assert.ok((await disableVoucher(h.db, OWNER, disabledId.id, h.now())).ok);
  await h.voucher({ code: "LEWAT", claimUntil: "2026-12-10T11:00" }); // 04:00Z, one hour after T0
  await h.voucher({ code: "PENUH", maxRedemptions: 1 });
  h.db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-held', 'sudah-pakai', 'x@contoh.example', 'active', '2026-12-01')").run();
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) SELECT 'vr-held', id, 't-held', '2026-12-01T00:00:00.000Z' FROM signup_vouchers WHERE code = 'PENUH'").run();
  h.advance(2 * 3_600_000);
  for (const [index, code] of ["TIDAK-ADA", "MATI", "LEWAT", "PENUH", "ab", "bukan kode!", "X".repeat(33), 42].entries()) {
    const email = `r${index}@contoh.example`;
    const proof = await h.start(email);
    refusedOnVoucherField(await h.finish(email, proof, code, `toko-r${index}`));
    assert.equal(h.challengeState(email), "sent", `${String(code)}: the email challenge is not consumed`);
  }
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants"), 1, "no tenant beyond the seeded one");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 1);
  assert.deepEqual(h.opened, []);
});

test("(1) order: the voucher is checked after the rate limit and Turnstile, never before", async () => {
  const h = await harness();
  const proof = await h.start("o@contoh.example");
  h.setTurnstile(false);
  const robot = await h.finish("o@contoh.example", proof, "TIDAK-ADA", "toko-o");
  assert.ok(robot.status === 400 && "errors" in robot && robot.errors?.turnstile && !robot.errors.voucher, "Turnstile answers first");
  h.setTurnstile(true);
  // Use up the signup limit of one network, then a bad code from it still gets 429, not the voucher answer.
  for (let index = 0; index < 5; index += 1) await h.finish("o@contoh.example", { challengeId: "bad", code: "bad" }, undefined, "toko-o", {}, "192.0.2.77");
  const limited = await h.finish("o@contoh.example", proof, "TIDAK-ADA", "toko-o", {}, "192.0.2.77");
  assert.equal(limited.status, 429, "the rate limit answers before the voucher");
  const shape = await h.finish("o@contoh.example", { challengeId: "short", code: "1" }, "TIDAK-ADA", "toko-o");
  assert.ok(shape.status === 400 && "errors" in shape && shape.errors?.emailCode, "a malformed proof is refused before the voucher check");
  assert.equal(h.challengeState("o@contoh.example"), "sent");
});

test("(2)+(3) lost race: the trigger aborts the whole batch, the loser gets the voucher error (not the slug error) and keeps its code", async () => {
  const h = await harness();
  const voucherId = await h.voucher({ code: "SATU", maxRedemptions: 1 });
  const proof = await h.start("race@contoh.example");
  // Another signup takes the last slot between this signup's check and its batch.
  const prepare = h.db.prepare.bind(h.db);
  let stolen = false;
  h.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!/FROM signup_vouchers v\s+WHERE v.code = \?/.test(sql)) return statement;
    const bind = statement.bind.bind(statement);
    return Object.assign(statement, {
      bind: (...values: unknown[]) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        return Object.assign(bound, {
          first: async (...args: unknown[]) => {
            const row = await (first as (...a: unknown[]) => Promise<unknown>)(...args);
            if (!stolen) {
              stolen = true;
              h.db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-winner', 'pemenang', 'w@contoh.example', 'provisioning', '2026-12-10')").run();
              h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr-w', ?, 't-winner', '2026-12-10T03:00:00.000Z')").run(voucherId);
            }
            return row;
          },
        });
      },
    });
  }) as typeof h.db.prepare;
  // The loser asks for the winner's slug too: the voucher error must still win over the slug branch.
  const lost = await h.finish("race@contoh.example", proof, "SATU", "pemenang");
  h.db.prepare = prepare;
  assert.ok(stolen, "the check passed before the slot was taken");
  refusedOnVoucherField(lost);
  assert.equal(h.challengeState("race@contoh.example"), "sent", "the batch rolled back the consumption");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants WHERE owner_email = 'race@contoh.example'"), 0);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions"), 1);
});

test("(2) concurrent signups for the last slot: exactly one tenant holds a redemption; every loser is refused on the voucher field with its code unconsumed", async () => {
  const h = await harness();
  await h.voucher({ code: "TERAKHIR", maxRedemptions: 1 });
  const emails = Array.from({ length: 4 }, (_, index) => `c${index}@contoh.example`);
  const proofs: { challengeId: string; code: string }[] = [];
  for (const email of emails) proofs.push(await h.start(email));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reserved = 0;
  await quiet(async () => {
    const runs = emails.map((email, index) =>
      h.finish(email, proofs[index], "terakhir", `balap-${index}`, { checkpoint: async (step: string) => { if (step === "reserve") { reserved += 1; await gate; } } }),
    );
    // Every loser answers without waiting for the winner, which is held at its reserve checkpoint.
    const settled = await Promise.all(runs.map((run) => Promise.race([run, new Promise((resolve) => setTimeout(() => resolve("held"), 200))])));
    assert.equal(reserved, 1, "one reservation");
    assert.equal(settled.filter((result) => result === "held").length, 1);
    for (const result of settled) if (result !== "held") refusedOnVoucherField(result as { status: number; errors?: Record<string, string> });
    assert.equal(h.count("SELECT COUNT(*) AS n FROM voucher_redemptions r JOIN tenants t ON t.id = r.tenant_id WHERE t.status = 'provisioning'"), 1);
    assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants"), 1);
    assert.equal(h.count("SELECT COUNT(*) AS n FROM signup_email_challenges WHERE state = 'sent'"), 3, "the losers' codes are unconsumed");
    release();
    await Promise.all(runs);
  });
});

test("(3) release: signup cleanup, the stale-provisioning sweep and a deleted tenant row all give the slot back", async () => {
  const h = await harness();
  const voucherId = await h.voucher({ code: "SLOT", maxRedemptions: 1 });
  // Signup cleanup: reserved, then the store fails; the tenant is purging and the slot is free again.
  const first = await h.start("p1@contoh.example");
  assert.equal((await quiet(() => h.finish("p1@contoh.example", first, "SLOT", "gagal-1"))).status, 500);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenants WHERE status = 'purging'"), 1);
  // Held by a provisioning tenant: refused.
  h.db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-stale', 'macet', 's@contoh.example', 'provisioning', '2026-12-10T02:00:00.000Z')").run();
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr-stale', ?, 't-stale', '2026-12-10T02:00:00.000Z')").run(voucherId);
  const blocked = await h.start("p2@contoh.example");
  refusedOnVoucherField(await h.finish("p2@contoh.example", blocked, "SLOT", "tunggu"));
  // The stale-provisioning sweep moves it to purging: the slot comes back.
  await quiet(() => runPurges(h.env, h.now()));
  assert.equal((h.db.sqlite.prepare("SELECT status FROM tenants WHERE id = 't-stale'").get() as { status: string }).status, "purging");
  const second = await h.start("p3@contoh.example");
  assert.equal((await quiet(() => h.finish("p3@contoh.example", second, "SLOT", "gagal-2"))).status, 500, "claimed, then the stub store fails");
  // A deleted (never-active) tenant row no longer counts either.
  h.db.sqlite.prepare("UPDATE tenants SET status = 'active' WHERE slug = 'gagal-2'").run();
  const full = await h.start("p4@contoh.example");
  refusedOnVoucherField(await h.finish("p4@contoh.example", full, "SLOT", "tunggu-2"));
  // The purge's final delete removes the child rows first; here only the tenant row matters.
  h.db.sqlite.exec("PRAGMA foreign_keys = OFF; DELETE FROM tenants WHERE slug = 'gagal-2'; PRAGMA foreign_keys = ON;");
  assert.equal((await quiet(() => h.finish("p4@contoh.example", full, "SLOT", "gagal-3"))).status, 500, "the slot is free once the row is gone");
  assert.equal(h.opened.length, 3);
  const [row] = await listVouchers(h.db);
  assert.equal(row.held, 0, "every claimant is purging or gone");
});

test("(6) create and disable are platform_owner only: support and a seller (no platform user) get 403; support may read", async () => {
  const h = await harness();
  const body = JSON.stringify({ code: "ROLE10", kind: "percent", value: 10, maxRedemptions: 3 });
  const post = (locals: Record<string, unknown>) =>
    vouchersRoute.POST({ request: new Request("https://app.adsbook.id/api/platform/vouchers", { method: "POST", body }), locals: { runtimeEnv: { PLATFORM_DB: h.db }, ...locals } } as never);
  assert.equal((await post({ platformUser: SUPPORT })).status, 403);
  assert.equal((await post({})).status, 403, "a seller has no platform user");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM signup_vouchers"), 0);
  const created = await post({ platformUser: OWNER });
  assert.equal(created.status, 201);
  const { data } = (await created.json()) as { data: { id: string } };
  const disable = (locals: Record<string, unknown>) =>
    voucherRoute.POST({ request: new Request("https://app.adsbook.id/x", { method: "POST", body: JSON.stringify({ op: "disable" }) }), params: { id: data.id }, locals: { runtimeEnv: { PLATFORM_DB: h.db }, ...locals } } as never);
  assert.equal((await disable({ platformUser: SUPPORT })).status, 403);
  assert.equal((await disable({})).status, 403);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM signup_vouchers WHERE disabled_at IS NOT NULL"), 0);
  // Support reads through the console page (guarded by the platform session), which calls listVouchers.
  assert.equal((await listVouchers(h.db))[0].code, "ROLE10");
  assert.equal((await disable({ platformUser: OWNER })).status, 200);
  const audit = h.db.sqlite.prepare("SELECT created_by, disabled_by FROM signup_vouchers").get() as { created_by: string; disabled_by: string };
  assert.deepEqual({ ...audit }, { created_by: OWNER.email, disabled_by: OWNER.email });
});

test("(6) create refuses percent outside 1–90, a fixed amount off Rp100, a cycle left under Rp10.000, and a duplicate code in any case", async () => {
  const h = await harness();
  const create = (input: Record<string, unknown>) => createVoucher(h.db, OWNER, { code: "BARU", maxRedemptions: 1, ...input }, h.now());
  for (const value of [0, 91, 12.5]) assert.equal((await create({ kind: "percent", value })).ok, false, `percent ${value}`);
  for (const value of [150, 50, 0]) assert.equal((await create({ kind: "fixed_idr", value })).ok, false, `fixed ${value}`);
  const under = await create({ kind: "fixed_idr", value: 140_000 });
  assert.ok(!under.ok && /1 Bulan/.test(under.error), "149.000 − 140.000 < 10.000 on the 1-month cycle");
  assert.ok((await create({ code: "TAHUNAN", kind: "fixed_idr", value: 140_000, cycles: ["12m"] })).ok, "fine when only the yearly cycle is eligible");
  assert.ok((await create({ code: "PAS-10K", kind: "fixed_idr", value: 139_000 })).ok, "exactly Rp10.000 left is allowed");
  assert.ok((await create({ code: "Launch50", kind: "percent", value: 50 })).ok);
  const duplicate = await create({ code: "launch50", kind: "percent", value: 20 });
  assert.ok(!duplicate.ok && duplicate.status === 409, "codes are unique whatever their case");
  assert.equal((await create({ code: "x", kind: "percent", value: 10 })).ok, false, "too short");
  assert.equal((await create({ kind: "percent", value: 10, maxRedemptions: 0 })).ok, false, "quota ≥ 1");
  assert.equal((await create({ kind: "percent", value: 10, cycles: ["2m"] })).ok, false, "unknown cycle");
  const stored = h.db.sqlite.prepare("SELECT code, cycles FROM signup_vouchers WHERE code = 'LAUNCH50'").get() as { code: string; cycles: string | null };
  assert.deepEqual({ ...stored }, { code: "LAUNCH50", cycles: null });
});

test("(6) create takes camelCase only and refuses an impossible WIB date instead of rolling it over", async () => {
  const { wibToIso } = await import("./vouchers.ts");
  assert.equal(wibToIso("2026-12-31T23:59"), "2026-12-31T16:59:00.000Z");
  assert.equal(wibToIso("2028-02-29T00:00"), "2028-02-28T17:00:00.000Z", "a real leap day");
  for (const value of ["2026-02-30T10:00", "2026-02-29T10:00", "2026-04-31T08:00", "2026-13-01T00:00", "2026-12-01T24:00", "2026-12-01T10:60"]) {
    assert.equal(wibToIso(value), null, value);
  }
  const h = await harness();
  const impossible = await createVoucher(h.db, OWNER, { code: "FEB30", kind: "percent", value: 10, maxRedemptions: 1, claimUntil: "2027-02-30T10:00" }, h.now());
  assert.ok(!impossible.ok && impossible.status === 422, "Feb 30 refused");
  const snake = await createVoucher(h.db, OWNER, { code: "SNAKE", kind: "percent", value: 10, max_redemptions: 5 }, h.now());
  assert.ok(!snake.ok && snake.status === 422, "max_redemptions is not read");
  assert.equal(h.count("SELECT COUNT(*) AS n FROM signup_vouchers"), 0);
});

test("(2) a redemption is immutable: moving it to another voucher or store aborts; settlement's invoice_id/used_at update still works", async () => {
  const h = await harness();
  assert.ok((await createVoucher(h.db, OWNER, { code: "IMMU", kind: "percent", value: 10, maxRedemptions: 5 }, h.now())).ok);
  assert.ok((await createVoucher(h.db, OWNER, { code: "LAIN", kind: "percent", value: 10, maxRedemptions: 5 }, h.now())).ok);
  const ids = h.db.sqlite.prepare("SELECT id FROM signup_vouchers ORDER BY code").all() as { id: string }[];
  const [immu, lain] = [ids[0].id, ids[1].id];
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr-1', ?, 't-x', ?)").run(immu, h.now().toISOString());
  assert.throws(() => h.db.sqlite.prepare("UPDATE voucher_redemptions SET voucher_id = ? WHERE id = 'vr-1'").run(lain), /voucher_redemption_immutable/);
  assert.throws(() => h.db.sqlite.exec("UPDATE voucher_redemptions SET tenant_id = 't-y' WHERE id = 'vr-1'"), /voucher_redemption_immutable/);
  h.db.sqlite.exec("UPDATE voucher_redemptions SET invoice_id = 'inv-1', used_at = '2026-12-01T00:00:00.000Z' WHERE id = 'vr-1'");
  const row = h.db.sqlite.prepare("SELECT voucher_id, tenant_id, invoice_id FROM voucher_redemptions WHERE id = 'vr-1'").get() as Record<string, string>;
  assert.deepEqual({ ...row }, { voucher_id: immu, tenant_id: "t-x", invoice_id: "inv-1" });
});

test("(7) MRR at list price, revenue at net; an invoice row from before the migration counts as before", async () => {
  const db = createSqliteD1();
  await ensureControlPlane(db, PLATFORM_CHAIN);
  const at = "2026-12-05T03:00:00.000Z";
  db.sqlite.exec(`INSERT INTO tenants (id, slug, owner_email, status, created_at, subscription_ends_at, grace_ends_at) VALUES
    ('t-new', 'baru', 'n@x.test', 'active', '2026-12-01', '2027-01-04T03:00:00.000Z', '2027-01-06T03:00:00.000Z'),
    ('t-old', 'lama', 'o@x.test', 'active', '2026-11-01', '2027-01-04T03:00:00.000Z', '2027-01-06T03:00:00.000Z')`);
  db.sqlite.exec(`INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, list_amount_idr, discount_idr, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at) VALUES
    ('inv-d', 'ADB-D', 't-new', '1m', 30, 74500, 149000, 74500, 8195, 82695, 'QRIS', 'paid', '${at}', '${at}', '${at}')`);
  db.sqlite.exec(`INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at) VALUES
    ('inv-o', 'ADB-O', 't-old', '1m', 30, 149000, 16390, 165390, 'QRIS', 'paid', '${at}', '${at}', '${at}')`);
  const now = new Date("2026-12-10T03:00:00.000Z");
  const kpis = await overviewKpis(db, now);
  assert.equal(kpis.estimatedMrr, 149000 * 2, "the next renewal is at list price for both");
  assert.equal(kpis.collectedThisMonth, 74500 + 149000, "revenue is what was billed before PPN");
  assert.equal((await invoiceTotals(db, now)).revenueThisMonth, 74500 + 149000);
});

test("(7) the PDF of a discounted invoice shows the voucher line; a pre-migration row renders unchanged", async () => {
  const h = await harness();
  const voucherId = await h.voucher({ code: "LAUNCH50" });
  h.db.sqlite.exec(`INSERT INTO tenants (id, slug, store_name, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'Toko A', 'a@x.test', 'active', '2026-12-01')`);
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at, invoice_id, used_at) VALUES ('vr-a', ?, 't-a', '2026-12-01T00:00:00.000Z', 'inv-d', '2026-12-02T03:05:00Z')").run(voucherId);
  h.db.sqlite.exec(`INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, list_amount_idr, discount_idr, voucher_redemption_id, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at) VALUES
    ('inv-d', 'ADB-20261202-DISC01', 't-a', '1m', 30, 74500, 149000, 74500, 'vr-a', 8195, 82695, 'QRIS', 'paid', '2026-12-03T03:00:00Z', '2026-12-02T03:05:00Z', '2026-12-02T03:00:00Z')`);
  h.db.sqlite.exec(`INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at) VALUES
    ('inv-o', 'ADB-20261101-OLD001', 't-a', '1m', 30, 149000, 16390, 165390, 'QRIS', 'paid', '2026-11-02T03:00:00Z', '2026-11-01T03:05:00Z', '2026-11-01T03:00:00Z')`);
  const locals = { runtimeEnv: { PLATFORM_DB: h.db }, tenantContext: { tenantId: "t-a", isDemo: false, primaryHost: "toko-a.adsbook.my.id", host: "toko-a.adsbook.my.id" }, tenant: { slug: "toko-a", name: "Toko A" }, admin: { role: "owner", username: "owner", readOnly: false } };
  const pdf = async (id: string) => {
    const response = await pdfRoute.GET({ params: { id }, locals } as never);
    assert.equal(response.status, 200);
    return new TextDecoder("latin1").decode(new Uint8Array(await response.arrayBuffer()));
  };
  const discounted = await pdf("inv-d");
  assert.match(discounted, /\(Diskon voucher \\\(LAUNCH50\\\)\) Tj/, "the discount line names the code");
  assert.match(discounted, /\(- Rp 74\.500\) Tj/);
  assert.match(discounted, /\(Rp 149\.000\) Tj/, "the cycle price stays on the item line");
  assert.match(discounted, /\(Rp 82\.695\) Tj/, "net + PPN");
  assert.ok(discounted.indexOf("Diskon voucher") < discounted.indexOf("Subtotal Paket"), "between the cycle price and the subtotal");
  const old = await pdf("inv-o");
  assert.doesNotMatch(old, /Diskon voucher/);
  assert.match(old, /\(Rp 149\.000\) Tj/);
  assert.match(old, /\(Rp 165\.390\) Tj/);
});

test("display: /admin/billing shows the open voucher, each eligible cycle's net + PPN, and the last moment it is open", async () => {
  const billingRoute = await import("../pages/api/admin/billing/index.ts");
  const h = await harness();
  const voucherId = await h.voucher({ code: "LAUNCH50", cycles: ["1m", "12m"] });
  h.db.sqlite.exec("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'a@x.test', 'active', '2026-12-01')");
  const claimedAt = new Date(Date.now() - 86_400_000).toISOString();
  h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) VALUES ('vr-a', ?, 't-a', ?)").run(voucherId, claimedAt);
  const summary = await billingRoute.billingSummary(h.db, {}, "t-a");
  assert.deepEqual(summary.voucher, { code: "LAUNCH50", kind: "percent", value: 50, openUntil: new Date(Date.parse(claimedAt) + 30 * 86_400_000).toISOString() });
  const byCode = Object.fromEntries(summary.cycles.map((cycle) => [cycle.code, [cycle.amount, cycle.vat, cycle.total, cycle.listAmount]]));
  assert.deepEqual(byCode["1m"], [74_500, 8_195, 82_695, 149_000], "PR-45: 1m at Rp74.500 + PPN");
  assert.deepEqual(byCode["3m"], [399_000, 43_890, 442_890, null], "an ineligible cycle stays at list price");
  assert.deepEqual(byCode["12m"], [745_000, 81_950, 826_950, 1_490_000]);
  h.db.sqlite.exec("UPDATE voucher_redemptions SET invoice_id = 'inv-x', used_at = '2026-12-09T00:00:00.000Z'");
  const after = await billingRoute.billingSummary(h.db, {}, "t-a");
  assert.equal(after.voucher, null, "a used voucher is no longer shown");
  assert.ok(after.cycles.every((cycle) => cycle.listAmount === null));
});

// ── T-77: claim at payment (`POST /api/admin/billing/voucher`) ──────────────

const claimRoute = await import("../pages/api/admin/billing/voucher.ts");
const { createInvoice, settleInvoice, subscriptionRefusal } = await import("./billing.ts");
const { canAccessAdminRoute, unsafeRequestVerdict } = await import("../lib/auth.ts");
const { inspectRefusal } = await import("./inspect.ts");
const { demoRefusal } = await import("./demo.ts");

const RAIL = { PLATFORM_AUTOLARIS_API_KEY: "platform-key", PLATFORM_AUTOLARIS_BASE_URL: "https://autolaris.test" };
/** The provider as createInvoice needs it: one channel list, one instruction. */
const autolaris = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/h2h/list_payment")) return Response.json({ rc: "00", data: [{ channel_code: "VABCA", name: "BCA", admin: "4000", tipe_admin: "fix" }] });
  const body = JSON.parse(String(init?.body)) as { amount: string };
  return Response.json({ rc: "00", ket: "Sukses", data: { trx_id: `trx-${crypto.randomUUID()}`, virtual_account: "8779611150001393", qr: "", url: "", amount: Number(body.amount), admin: 4000, total: Number(body.amount) + 4000 } });
}) as typeof fetch;
const buyer = { name: "Toko", email: "a@x.test", phone: "081234567890" };

async function claimHarness() {
  const h = await harness();
  const store = (id: string, extra = "") =>
    h.db.sqlite.exec(`INSERT INTO tenants (id, slug, owner_email, status, created_at${extra ? ", subscription_ends_at" : ""}) VALUES ('${id}', 'slug-${id}', '${id}@x.test', 'active', '2026-12-01'${extra ? `, '${extra}'` : ""})`);
  let ip = 0;
  const claim = async (
    tenantId: string,
    body: unknown,
    over: { role?: string; readOnly?: boolean; isDemo?: boolean; ip?: string; username?: string } = {},
  ) => {
    const request = new Request(`https://slug-${tenantId}.adsbook.my.id/api/admin/billing/voucher`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": over.ip ?? `198.51.100.${(ip += 1) % 250}` },
      body: JSON.stringify(body),
    });
    const locals = {
      runtimeEnv: { PLATFORM_DB: h.db },
      tenantContext: { tenantId, isDemo: over.isDemo ?? false, slug: `slug-${tenantId}` },
      admin: { role: over.role ?? "owner", username: over.username ?? `owner-${tenantId}`, mustChangePassword: false, readOnly: over.readOnly ?? false },
    };
    const response = await claimRoute.POST({ request, locals } as never);
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const redemptions = (tenantId?: string) =>
    tenantId ? h.count("SELECT COUNT(*) AS n FROM voucher_redemptions WHERE tenant_id = ?", tenantId) : h.count("SELECT COUNT(*) AS n FROM voucher_redemptions");
  const applied = () => h.count("SELECT COUNT(*) AS n FROM tenant_events WHERE kind = 'voucher_applied'");
  return { ...h, store, claim, redemptions, applied };
}

test("T-77 applied: an owner and an admin claim; the next eligible invoice bills the net with PPN on the net; the store comes from the host, never the body", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "LAUNCH50", maxRedemptions: 5, cycles: ["1m", "12m"] });
  h.store("t-a");
  h.store("t-b");
  const owner = await h.claim("t-a", { code: " launch50 ", tenantId: "t-b" });
  assert.equal(owner.status, 200);
  assert.equal(owner.body.data.outcome, "applied");
  assert.equal(owner.body.data.voucher.code, "LAUNCH50", "the refreshed billing data carries the open voucher");
  assert.deepEqual(owner.body.data.cycles.find((cycle: { code: string }) => cycle.code === "1m"), { code: "1m", days: 30, amount: 74_500, vat: 8_195, total: 82_695, label: "1 Bulan", listAmount: 149_000 });
  assert.equal(owner.body.data.cycles.find((cycle: { code: string }) => cycle.code === "3m").listAmount, null, "an ineligible cycle stays at list price");
  assert.equal(h.redemptions("t-a"), 1);
  assert.equal(h.redemptions("t-b"), 0, "a tenant id in the body is ignored");
  const admin = await h.claim("t-b", { code: "LAUNCH50" }, { role: "admin", username: "admin-b" });
  assert.equal(admin.status, 200);
  const event = { ...(h.db.sqlite.prepare("SELECT actor, detail_json FROM tenant_events WHERE kind = 'voucher_applied' AND tenant_id = 't-b'").get() as object) };
  assert.deepEqual(event, { actor: "admin-b", detail_json: JSON.stringify({ code: "LAUNCH50" }) });
  const invoice = await createInvoice(h.db, RAIL, { tenantId: "t-a", cycle: "1m", channel: "VABCA", customer: buyer }, new Date(), autolaris);
  assert.ok(invoice.ok);
  const row = invoice.ok ? invoice.value : null!;
  assert.deepEqual([row.amount_idr, row.vat_idr, row.list_amount_idr, row.discount_idr], [74_500, 8_195, 149_000, 74_500]);
  const ineligible = await createInvoice(h.db, RAIL, { tenantId: "t-b", cycle: "3m", channel: "VABCA", customer: buyer }, new Date(), autolaris);
  assert.ok(ineligible.ok && ineligible.value.amount_idr === 399_000 && ineligible.value.voucher_redemption_id === null);
});

test("T-77 refused: unknown, disabled, past claim_until, full and malformed answer one message and write nothing", async () => {
  const h = await claimHarness();
  const mati = await h.voucher({ code: "MATI", maxRedemptions: 5 });
  assert.ok((await disableVoucher(h.db, OWNER, mati, h.now())).ok);
  await h.voucher({ code: "LEWAT", maxRedemptions: 5 });
  h.db.sqlite.exec("UPDATE signup_vouchers SET claim_until = '2026-01-01T00:00:00.000Z' WHERE code = 'LEWAT'");
  await h.voucher({ code: "PENUH", maxRedemptions: 1 });
  h.store("t-held");
  h.db.sqlite.exec("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) SELECT 'vr-held', id, 't-held', '2026-12-01T00:00:00.000Z' FROM signup_vouchers WHERE code = 'PENUH'");
  h.store("t-a");
  for (const code of ["TIDAK-ADA", "MATI", "LEWAT", "PENUH", "ab", "bukan kode!", "X".repeat(33), 42, "", null]) {
    const refused = await h.claim("t-a", { code });
    assert.equal(refused.status, 422, String(code));
    assert.equal(refused.body.error, VOUCHER_UNAVAILABLE_MESSAGE, `${String(code)}: one message`);
  }
  assert.equal(h.redemptions("t-a"), 0);
  assert.equal(h.applied(), 0);
});

test("T-77 already-has-voucher: open, used or lapsed, from signup or payment, even when the new code is full; two tabs of one store give one redemption", async () => {
  const h = await claimHarness();
  const old = await h.voucher({ code: "LAMA", maxRedemptions: 10 });
  await h.voucher({ code: "PENUH", maxRedemptions: 1 });
  await h.voucher({ code: "BARU", maxRedemptions: 10 });
  h.store("t-full");
  h.db.sqlite.exec("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) SELECT 'vr-full', id, 't-full', '2026-12-01T00:00:00.000Z' FROM signup_vouchers WHERE code = 'PENUH'");
  const seed = h.db.sqlite.prepare("INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at, invoice_id, used_at) VALUES (?, ?, ?, ?, ?, ?)");
  h.store("t-open");
  seed.run("vr-open", old, "t-open", new Date().toISOString(), null, null);
  h.store("t-used");
  seed.run("vr-used", old, "t-used", "2026-12-01T00:00:00.000Z", "inv-1", "2026-12-02T00:00:00.000Z");
  h.store("t-lapsed");
  seed.run("vr-lapsed", old, "t-lapsed", "2026-10-01T00:00:00.000Z", null, null);
  for (const tenant of ["t-open", "t-used", "t-lapsed"]) {
    for (const code of ["PENUH", "BARU"]) {
      const answer = await h.claim(tenant, { code });
      assert.equal(answer.status, 409, `${tenant} ${code}`);
      assert.equal(answer.body.error, "Toko ini sudah pernah memakai voucher.");
    }
  }
  h.store("t-pay");
  assert.equal((await h.claim("t-pay", { code: "BARU" })).status, 200);
  assert.equal((await h.claim("t-pay", { code: "BARU" })).status, 409, "a payment claim counts the same");
  // Two tabs at once: both pass the pre-check, the second insert loses on UNIQUE(tenant_id).
  h.store("t-tabs");
  const before = h.db.queries.length;
  const both = await Promise.all([h.claim("t-tabs", { code: "BARU" }), h.claim("t-tabs", { code: "BARU" })]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal(h.db.queries.slice(before).filter((sql) => sql.startsWith("INSERT INTO voucher_redemptions")).length, 2, "the race reached the insert both times");
  assert.equal(h.redemptions("t-tabs"), 1);
  assert.equal(h.count("SELECT COUNT(*) AS n FROM tenant_events WHERE kind = 'voucher_applied' AND tenant_id = 't-tabs'"), 1);
});

test("T-77 two stores race for the last slot: exactly one redemption, the loser is refused", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "SATU", maxRedemptions: 1 });
  h.store("t-a");
  h.store("t-b");
  const before = h.db.queries.length;
  const answers = await Promise.all([h.claim("t-a", { code: "SATU" }), h.claim("t-b", { code: "SATU" })]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 422]);
  assert.equal(h.db.queries.slice(before).filter((sql) => sql.startsWith("INSERT INTO voucher_redemptions")).length, 2, "the loser lost inside the trigger, not at the pre-check");
  assert.equal(answers.find((answer) => answer.status === 422)!.body.error, VOUCHER_UNAVAILABLE_MESSAGE);
  assert.equal(h.redemptions(), 1);
  assert.equal(h.applied(), 1);
});

test("T-77 a subscribed store may claim; its renewal is discounted once, the next one is full price", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "RENEW", maxRedemptions: 5 });
  h.store("t-sub", new Date(Date.now() + 10 * 86_400_000).toISOString());
  assert.equal((await h.claim("t-sub", { code: "RENEW" })).status, 200);
  const first = await createInvoice(h.db, RAIL, { tenantId: "t-sub", cycle: "1m", channel: "VABCA", customer: buyer }, new Date(), autolaris);
  assert.ok(first.ok && first.value.amount_idr === 74_500);
  assert.equal(await settleInvoice(h.db, first.ok ? first.value.id : "", "advice", new Date()), "credited");
  const next = await createInvoice(h.db, RAIL, { tenantId: "t-sub", cycle: "1m", channel: "VABCA", customer: buyer }, new Date(), autolaris);
  assert.ok(next.ok && next.value.amount_idr === 149_000 && next.value.voucher_redemption_id === null);
});

test("T-77 rate limit: the 11th attempt per store, and per IP across stores, is refused and writes nothing; a store error refuses", async () => {
  const realNow = Date.now;
  const fixed = Math.floor(realNow() / 3_600_000) * 3_600_000 + 60_000; // one window for the whole test
  Date.now = () => fixed;
  try {
    const h = await claimHarness();
    await h.voucher({ code: "GOOD", maxRedemptions: 50 });
    h.store("t-a");
    for (let index = 0; index < 10; index += 1) assert.equal((await h.claim("t-a", { code: "SALAH" })).status, 422);
    const limited = await h.claim("t-a", { code: "GOOD" });
    assert.equal(limited.status, 429, "11th per store, from a fresh IP");
    assert.equal(h.redemptions("t-a"), 0);
    for (let index = 0; index < 10; index += 1) {
      h.store(`t-ip${index}`);
      assert.equal((await h.claim(`t-ip${index}`, { code: "SALAH" }, { ip: "203.0.113.9" })).status, 422);
    }
    h.store("t-ip10");
    assert.equal((await h.claim("t-ip10", { code: "GOOD" }, { ip: "203.0.113.9" })).status, 429, "11th per IP across stores");
    assert.equal(h.redemptions(), 0);
    h.store("t-err");
    h.db.failWhen = /rate_limits/;
    assert.equal((await quiet(() => h.claim("t-err", { code: "GOOD" }))).status, 429, "a rate-limit store error refuses");
    h.db.failWhen = null;
    assert.equal(h.redemptions(), 0);
    assert.equal(h.applied(), 0);
  } finally {
    Date.now = realNow;
  }
});

test("T-77 forbidden: read-only, demo, staff roles and a missing Origin are refused; Preview and Expired stores are never 402", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "GOOD", maxRedemptions: 50 });
  h.store("t-a");
  assert.equal((await h.claim("t-a", { code: "GOOD" }, { readOnly: true })).status, 403);
  assert.equal((await h.claim("t-a", { code: "GOOD" }, { isDemo: true })).status, 403);
  for (const role of ["advertiser", "customer_service", "warehouse", "nobody"]) {
    assert.equal((await h.claim("t-a", { code: "GOOD" }, { role })).status, 403, role);
    assert.equal(canAccessAdminRoute(role as never, "/api/admin/billing/voucher"), false, `${role}: the middleware refuses first`);
  }
  for (const role of ["owner", "admin"] as const) assert.equal(canAccessAdminRoute(role, "/api/admin/billing/voucher"), true);
  assert.equal(h.redemptions(), 0);
  assert.equal(inspectRefusal("/api/admin/billing/voucher", "POST")?.status, 403, "an inspect session is refused before the route");
  assert.equal(demoRefusal("/api/admin/billing/voucher", "POST")?.status, 403, "the demo store is refused before the route");
  const url = new URL("https://slug-t-a.adsbook.my.id/api/admin/billing/voucher");
  assert.equal(unsafeRequestVerdict(new Request(url, { method: "POST", headers: { "sec-fetch-site": "same-origin" } }), url), "forbidden", "a missing Origin");
  for (const state of ["preview", "expired", "grace", "subscribed"] as const) {
    assert.equal(subscriptionRefusal("/api/admin/billing/voucher", "POST", state), null, `${state}: no 402`);
  }
  h.store("t-preview");
  h.store("t-expired", "2026-01-01T00:00:00.000Z");
  assert.equal((await h.claim("t-preview", { code: "GOOD" })).status, 200);
  assert.equal((await h.claim("t-expired", { code: "GOOD" })).status, 200);
});

test("T-77 the redemption and voucher_applied are one batch: a failed event write leaves no redemption", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "GOOD", maxRedemptions: 5 });
  h.store("t-a");
  h.db.failWhen = /voucher_applied/;
  await assert.rejects(() => h.claim("t-a", { code: "GOOD" }));
  h.db.failWhen = null;
  assert.equal(h.redemptions(), 0);
  assert.equal((await h.claim("t-a", { code: "GOOD" })).status, 200, "nothing half-written blocks the retry");
});

test("T-77 a summary read that fails after the claim committed still answers applied; the redemption stands", async () => {
  const h = await claimHarness();
  await h.voucher({ code: "GOOD", maxRedemptions: 5 });
  h.store("t-a");
  h.db.failWhen = /SELECT subscription_ends_at, grace_ends_at FROM tenants/;
  const answer = await quiet(() => h.claim("t-a", { code: "GOOD" }));
  h.db.failWhen = null;
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.data, { outcome: "applied" }, "no summary: the client reloads billing");
  assert.equal(h.redemptions("t-a"), 1);
  assert.equal(h.applied(), 1);
});

// ADR-041 (T-49): Option A, the billing states, the platform AutoLaris rail,
// and the money invariants — a paid invoice credits its days exactly once,
// early renewal keeps remaining days, and only an explicit Advice settlement
// (or an audited grant) moves a store to subscribed.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  BILLING_CYCLES,
  GATEWAY_ROUNDING_IDR,
  autoLarisExpiry,
  billingState,
  checkInvoice,
  createInvoice,
  cycleTotalIdr,
  gatewayPhone,
  gatewayRequestAmount,
  grantSubscription,
  pollOpenInvoices,
  settleInvoice,
  subscriptionRefusal,
  vatIdr,
  type CycleCode,
} from "./billing.ts";
import { ensureControlPlane } from "./control-plane.ts";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";

const dir = new URL("./migrations/", import.meta.url);
const CHAIN = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort().map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));
const ENV = { PLATFORM_AUTOLARIS_API_KEY: "platform-key", PLATFORM_AUTOLARIS_BASE_URL: "https://autolaris.test", PLATFORM_AUTOLARIS_WEBHOOK_TOKEN: "hook-token" };
const NOW = new Date("2026-11-20T03:00:00.000Z");
const DAY = 86_400_000;

async function platform() {
  const db = createSqliteD1();
  await ensureControlPlane(db, CHAIN);
  db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'a@example.test', 'active', '2026-11-16')").run();
  db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-b', 'toko-b', 'b@example.test', 'active', '2026-11-16')").run();
  const tenant = (id = "t-a") =>
    ({ ...(db.sqlite.prepare("SELECT subscription_ends_at, grace_ends_at, cache_version FROM tenants WHERE id = ?").get(id) as object) }) as {
      subscription_ends_at: string | null;
      grace_ends_at: string | null;
      cache_version: number;
    };
  const events = (kind: string) => (db.sqlite.prepare("SELECT tenant_id, actor, detail_json FROM tenant_events WHERE kind = ?").all(kind) as object[]).map((row) => ({ ...row })) as { tenant_id: string; actor: string; detail_json: string }[];
  return { db, tenant, events };
}

type Call = { url: string; auth: string | null; body: Record<string, unknown> | null };
type Rounding = "ceil" | "round" | "floor";
/**
 * The provider's fee as it bills it: on top of the amount asked. Its rounding
 * of a percentage fee is unpublished, so the stand-in can use each.
 */
const providerFee = (channel: unknown, amount: number, rounding: Rounding = "ceil") =>
  channel === "QRIS" ? Math[rounding]((amount * 7) / 1000) : 4000;
function fakeAutoLaris(options: { advice?: { rc: string; ket: string }; create?: (body: Record<string, unknown>) => unknown; rounding?: Rounding } = {}) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, auth: headers.get("authorization"), body });
    if (url.endsWith("/api/h2h/list_payment")) {
      return Response.json({ rc: "00", data: [
        { channel_code: "COD", name: "COD", admin: "0", tipe_admin: "fix" },
        { channel_code: "QRIS", name: "QRIS", admin: "0.7", tipe_admin: "persen" },
        { channel_code: "VABCA", name: "BCA", admin: "4000", tipe_admin: "fix" },
        { channel_code: "OVO", name: "OVO", admin: "3", tipe_admin: "persen" },
      ] });
    }
    if (url.endsWith("/api/h2h/create_payment")) {
      return Response.json(options.create ? options.create(body!) : {
        rc: "00", ket: "Sukses",
        data: {
          trx_id: `trx-${calls.length}`, virtual_account: body!.channel_code === "VABCA" ? "8779611150001393" : "", qr: body!.channel_code === "QRIS" ? "00020101021226…6304ABCD" : "", url: "",
          amount: Number(body!.amount), admin: providerFee(body!.channel_code, Number(body!.amount), options.rounding), total: Number(body!.amount) + providerFee(body!.channel_code, Number(body!.amount), options.rounding),
        },
      });
    }
    if (url.endsWith("/api/h2h/advice")) return Response.json(options.advice ?? { rc: "02", ket: "PENDING" });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  return { fetcher, calls };
}

/** checkInvoice uses the shared AutoLarisClient, which calls the global fetch. */
async function withGlobalFetch<T>(fetcher: typeof fetch, run: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  globalThis.fetch = fetcher;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

const customer = { name: "Toko A", email: "a@example.test", phone: "081234567890" };

test("Option A: four cycles, exact IDR and days", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(BILLING_CYCLES).map(([code, cycle]) => [code, [cycle.days, cycle.amountIdr]])),
    { "1m": [30, 149_000], "3m": [90, 399_000], "6m": [180, 759_000], "12m": [365, 1_490_000] },
  );
});

test("BILL-5 states: preview with no end, subscribed before it, 48 hours of grace, then expired", () => {
  const ends = "2026-11-20T03:00:00.000Z";
  const grace = "2026-11-22T03:00:00.000Z";
  assert.equal(billingState({ subscriptionEndsAt: null }, NOW), "preview");
  assert.equal(billingState({ subscriptionEndsAt: ends, graceEndsAt: grace }, new Date(NOW.getTime() - 1)), "subscribed");
  assert.equal(billingState({ subscriptionEndsAt: ends, graceEndsAt: grace }, NOW), "grace");
  assert.equal(billingState({ subscriptionEndsAt: ends, graceEndsAt: grace }, new Date(Date.parse(grace) - 1)), "grace");
  assert.equal(billingState({ subscriptionEndsAt: ends, graceEndsAt: grace }, new Date(grace)), "expired");
});

test("a preview or expired store refuses buyer orders, quotes and domain claims; sign-in, admin and billing stay open", async () => {
  for (const [state, code] of [["preview", "SUBSCRIPTION_REQUIRED"], ["expired", "SUBSCRIPTION_EXPIRED"]] as const) {
    for (const [path, method] of [["/api/submit-order", "POST"], ["/api/submit-middle-order", "POST"], ["/api/record-abandoned-order", "POST"], ["/api/v1/checkout", "POST"], ["/api/shipping-rates", "GET"], ["/api/shipping-options", "POST"], ["/api/admin/domains", "POST"], ["/api/admin/abandoned-orders", "POST"], ["/api/submit-order/", "POST"]]) {
      const refused = subscriptionRefusal(path, method, state);
      assert.equal(refused?.status, 402, `${state} ${method} ${path}`);
      assert.equal((await refused!.json()).code, code);
    }
    for (const [path, method] of [["/", "GET"], ["/produk/x", "GET"], ["/hello", "POST"], ["/admin", "GET"], ["/admin/billing", "GET"], ["/api/admin/billing", "POST"], ["/api/admin/domains", "GET"], ["/api/admin/domains/x.com", "DELETE"], ["/api/admin/products", "POST"], ["/api/admin/abandoned-orders", "PATCH"], ["/api/admin/abandoned-orders", "GET"]]) {
      assert.equal(subscriptionRefusal(path, method, state), null, `${state} ${method} ${path}`);
    }
  }
  for (const state of ["subscribed", "grace"] as const) {
    assert.equal(subscriptionRefusal("/api/submit-order", "POST", state), null);
    assert.equal(subscriptionRefusal("/api/admin/domains", "POST", state), null);
  }
});

test("an invoice is written before the provider call, uses only the platform key, and stores the QRIS/VA instruction", async () => {
  const { db } = await platform();
  const net = fakeAutoLaris();
  const created = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "12m", channel: "vabca", customer }, NOW, net.fetcher);
  assert.ok(created.ok);
  const invoice = created.ok ? created.value : null!;
  assert.equal(invoice.status, "pending");
  assert.equal(invoice.amount_idr, 1_490_000);
  assert.equal(invoice.vat_idr, 163_900, "PPN 11% of the price, billed to the seller");
  assert.equal(invoice.total_idr, 1_653_900, "price + PPN: the gateway fee is not the seller's");
  assert.equal(invoice.admin_fee_idr, 4_000, "what the gateway keeps, out of the platform's share");
  assert.equal(invoice.virtual_account, "8779611150001393");
  assert.match(invoice.invoice_number, /^ADB-20261120-[A-Z2-9]{8}$/);
  const create = net.calls.find((call) => call.url.endsWith("/create_payment"))!;
  assert.equal(create.auth, "Bearer platform-key");
  assert.equal(create.body!.reff_id, invoice.invoice_number);
  assert.equal(create.body!.amount, "1649900", "asked net of the fee the provider adds on top");
  assert.equal(create.body!.expired, autoLarisExpiry(new Date(NOW.getTime() + DAY)));
  assert.equal(create.body!.expired, "20261121100000", "Jakarta time");
  assert.equal(create.body!.callback_url, "https://adsbook.id/api/platform/webhooks/autolaris/hook-token");
  assert.ok(net.calls.every((call) => call.auth === "Bearer platform-key"), "never a tenant key");

  // A new instruction withdraws the old one (it stays checkable for late payment).
  const second = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
  assert.ok(second.ok && second.value.qr_payload);
  const statuses = db.sqlite.prepare("SELECT status FROM subscription_invoices WHERE tenant_id = 't-a' ORDER BY created_at, rowid").all().map((row) => (row as { status: string }).status);
  assert.deepEqual(statuses, ["cancelled", "pending"]);
});

test("ADR-043: a seller is billed price + PPN 11% on every channel, and the gateway fee comes out of the platform's share", async () => {
  // 12% on a base of 11/12 of the price: exactly 11%, whole rupiah on every cycle.
  assert.deepEqual(
    (Object.keys(BILLING_CYCLES) as CycleCode[]).map((code) => [code, vatIdr(BILLING_CYCLES[code].amountIdr), cycleTotalIdr(code)]),
    [["1m", 16_390, 165_390], ["3m", 43_890, 442_890], ["6m", 83_490, 842_490], ["12m", 163_900, 1_653_900]],
  );
  for (const code of Object.keys(BILLING_CYCLES) as CycleCode[]) {
    assert.equal(vatIdr(BILLING_CYCLES[code].amountIdr) * 100, BILLING_CYCLES[code].amountIdr * 11, `${code}: nothing rounds`);
  }
  // A fixed fee is subtracted whole.
  assert.equal(gatewayRequestAmount(165_390, { fee: 3000, feeType: "fix" }), 162_390);
  assert.equal(gatewayRequestAmount(165_390, { fee: 6500, feeType: "fix" }), 158_890);
  // A percentage fee: the largest amount whose total, fee rounded up, does not
  // pass what the seller is billed. Whatever the provider's rounding, the
  // seller pays at most the bill and at most Rp2 less.
  for (const code of Object.keys(BILLING_CYCLES) as CycleCode[]) {
    const billed = cycleTotalIdr(code);
    const asked = gatewayRequestAmount(billed, { fee: 0.7, feeType: "persen" });
    for (const rounding of ["ceil", "round", "floor"] as const) {
      const total = asked + providerFee("QRIS", asked, rounding);
      assert.ok(total <= billed && total >= billed - GATEWAY_ROUNDING_IDR, `${code} ${rounding}: ${total} against ${billed}`);
    }
    assert.ok(asked + 1 + Math.ceil(((asked + 1) * 7) / 1000) > billed, `${code}: one rupiah more would overbill`);
  }
  assert.equal(gatewayRequestAmount(165_390, { fee: 0.7, feeType: "persen" }), 164_240);
  assert.equal(gatewayRequestAmount(100, { fee: 6500, feeType: "fix" }), -6400, "a fee above the bill leaves nothing to ask");
  // A rate finer than the usual one decimal is read as slightly dearer, never
  // cheaper: whatever the provider rounds, the seller stays at or under the bill.
  for (const fee of [0.0004, 0.6999, 0.7001, 0.75, 1.2345678, 3]) {
    for (const code of Object.keys(BILLING_CYCLES) as CycleCode[]) {
      const billed = cycleTotalIdr(code);
      const asked = gatewayRequestAmount(billed, { fee, feeType: "persen" });
      for (const rounding of ["ceil", "round", "floor"] as const) {
        const total = asked + Math[rounding]((asked * fee) / 100);
        assert.ok(total <= billed, `${code} at ${fee}% ${rounding}: ${total} passes ${billed}`);
      }
    }
  }

  // End to end, per channel and per rounding: the stored total is the provider's, and it is the bill.
  for (const rounding of ["ceil", "round", "floor"] as const) {
    const { db } = await platform();
    const net = fakeAutoLaris({ rounding });
    const qris = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
    assert.ok(qris.ok, rounding);
    const row = qris.ok ? qris.value : null!;
    assert.equal(row.amount_idr, 149_000);
    assert.equal(row.vat_idr, 16_390);
    assert.ok(row.total_idr <= 165_390 && row.total_idr >= 165_390 - GATEWAY_ROUNDING_IDR, `${rounding}: billed ${row.total_idr}`);
    assert.equal(row.total_idr, 164_240 + row.admin_fee_idr, "the provider's own sum");
    const va = await createInvoice(db, ENV, { tenantId: "t-b", cycle: "1m", channel: "VABCA", customer }, NOW, net.fetcher);
    assert.ok(va.ok && va.value.total_idr === 165_390 && va.value.admin_fee_idr === 4_000, "a fixed fee lands exactly");
  }
});

test("0013 on a live control plane: a paid invoice is untouched, an unpaid one is withdrawn and still credits a late payment", async () => {
  const { ensureSchemaUpgraded } = await import("../lib/schema-version.ts");
  const before = CHAIN.filter((file) => file.name < "0013");
  const db = createSqliteD1();
  await ensureSchemaUpgraded(db, { migrations: before, expected: before.length, cache: false });
  db.sqlite.exec(`
    INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'a@example.test', 'active', '2026-11-16'), ('t-b', 'toko-b', 'b@example.test', 'active', '2026-11-16');
    INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, admin_fee_idr, total_idr, channel_code, provider_trx_id, status, expires_at, paid_at, created_at) VALUES
      ('inv_paid', 'ADB-PAID', 't-a', '1m', 30, 149000, 3000, 152000, 'VABNI', 'trx-paid', 'paid', '2026-11-18T03:00:00.000Z', '2026-11-17T04:00:00.000Z', '2026-11-17T03:00:00.000Z'),
      ('inv_open', 'ADB-OPEN', 't-b', '1m', 30, 149000, 1043, 150043, 'QRIS', 'trx-open', 'pending', '2026-11-21T02:00:00.000Z', NULL, '2026-11-20T02:00:00.000Z'),
      ('inv_old', 'ADB-OLD', 't-b', '1m', 30, 149000, 1043, 150043, 'QRIS', 'trx-old', 'expired', '2026-11-17T02:00:00.000Z', NULL, '2026-11-16T02:00:00.000Z');
  `);
  await ensureControlPlane(db, CHAIN);
  const rows = db.sqlite.prepare("SELECT id, status, vat_idr, total_idr, paid_at FROM subscription_invoices ORDER BY id").all().map((row) => ({ ...(row as object) }));
  assert.deepEqual(rows, [
    { id: "inv_old", status: "expired", vat_idr: 0, total_idr: 150043, paid_at: null },
    { id: "inv_open", status: "cancelled", vat_idr: 0, total_idr: 150043, paid_at: null },
    { id: "inv_paid", status: "paid", vat_idr: 0, total_idr: 152000, paid_at: "2026-11-17T04:00:00.000Z" },
  ]);
  // The seller had already scanned the withdrawn QR: Advice still finds it, and the days are theirs.
  // The expired one was never paid, and stays so.
  const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const asked = (JSON.parse(String(init?.body ?? "{}")) as { transaction_id?: string }).transaction_id;
    return Response.json(asked === "trx-open" ? { rc: "00", ket: "PAID" } : { rc: "02", ket: "PENDING" });
  }) as typeof fetch;
  const polled = await withGlobalFetch(fetcher, () => pollOpenInvoices(db, ENV, NOW));
  assert.deepEqual(polled, { checked: 2, credited: 1 });
  const tenant = db.sqlite.prepare("SELECT subscription_ends_at FROM tenants WHERE id = 't-b'").get() as { subscription_ends_at: string };
  assert.equal(tenant.subscription_ends_at, new Date(NOW.getTime() + 30 * DAY).toISOString());
  assert.equal((db.sqlite.prepare("SELECT status FROM subscription_invoices WHERE id = 'inv_open'").get() as { status: string }).status, "paid");
});

test("the channel list's fee type is read loosely: a percentage stays a percentage whatever its casing", async () => {
  const { listBillingChannels } = await import("./billing.ts");
  const fetcher = (async () => Response.json({ rc: "00", data: [
    { channel_code: "QRIS", name: "QRIS", admin: "0.70", tipe_admin: " Persen " },
    { channel_code: "VABNI", name: "BNI", admin: "3000.0", tipe_admin: "FIX" },
    { channel_code: "VABRI", name: "BRI", admin: "3000.0" },
  ] })) as unknown as typeof fetch;
  assert.deepEqual((await listBillingChannels(ENV, fetcher)).map((row) => [row.code, row.fee, row.feeType]), [["QRIS", 0.7, "persen"], ["VABNI", 3000, "fix"], ["VABRI", 3000, "fix"]]);
});

test("the gateway is given a real number or none, never an invented one", () => {
  assert.equal(gatewayPhone(null, "", "0812-3456-7890"), "081234567890", "the first usable one, digits only");
  assert.equal(gatewayPhone("6281234567890", "081111111111"), "6281234567890");
  assert.equal(gatewayPhone(undefined, "", "  ", "12345"), null, "too short is no number");
  assert.equal(gatewayPhone(), null);
});

test("a provider total above price + PPN, or a fee the channel list did not quote, is refused and never shown as payable", async () => {
  const { db } = await platform();
  const previous = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    // The provider adds a larger fee than list_payment quoted: the seller would pay more than the bill.
    const dearer = fakeAutoLaris({ create: (body) => ({ rc: "00", data: { trx_id: "t1", qr: "q", amount: Number(body.amount), admin: 9000, total: Number(body.amount) + 9000 } }) });
    const over = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "VABCA", customer }, NOW, dearer.fetcher);
    assert.equal(over.ok || over.status, 502);
    // The provider bills the amount alone (fee deducted at settlement instead): the seller would underpay by the fee.
    const netted = fakeAutoLaris({ create: (body) => ({ rc: "00", data: { trx_id: "t2", qr: "q", amount: Number(body.amount), admin: 4000, total: Number(body.amount) } }) });
    const under = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "VABCA", customer }, NOW, netted.fetcher);
    assert.equal(under.ok || under.status, 502);
  } finally {
    console.error = previous;
  }
  const rows = db.sqlite.prepare("SELECT status, provider_trx_id, total_idr FROM subscription_invoices").all() as { status: string; provider_trx_id: string | null; total_idr: number }[];
  assert.deepEqual(rows.map((row) => [row.status, row.provider_trx_id, row.total_idr]), [["cancelled", null, 165_390], ["cancelled", null, 165_390]]);
  assert.equal(logged.length, 2, "each refusal is logged for the operator");
});

test("bad cycle, channel outside QRIS/VA, no platform key, or a provider refusal create nothing payable", async () => {
  const { db } = await platform();
  const net = fakeAutoLaris();
  assert.equal((await createInvoice(db, ENV, { tenantId: "t-a", cycle: "2m", channel: "QRIS", customer }, NOW, net.fetcher)).ok, false);
  for (const channel of ["COD", "OVO", "VAXX"]) {
    const refused = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel, customer }, NOW, net.fetcher);
    assert.equal(refused.ok || refused.status, 422, channel);
  }
  const unconfigured = await createInvoice(db, {}, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
  assert.equal(unconfigured.ok || unconfigured.status, 503);
  const previous = console.error;
  console.error = () => undefined;
  try {
    const rejecting = fakeAutoLaris({ create: () => ({ rc: "99", ket: "Ditolak" }) });
    const failed = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, rejecting.fetcher);
    assert.equal(failed.ok || failed.status, 502);
    const wrongAmount = fakeAutoLaris({ create: (body) => ({ rc: "00", data: { trx_id: "x", qr: "q", amount: 1000, admin: 0, total: 1000, ...{ reff: body.reff_id } } }) });
    assert.equal((await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, wrongAmount.fetcher)).ok, false);
  } finally {
    console.error = previous;
  }
  const rows = db.sqlite.prepare("SELECT status, provider_trx_id FROM subscription_invoices").all() as { status: string; provider_trx_id: string | null }[];
  assert.deepEqual(rows.map((row) => row.status), ["cancelled", "cancelled"], "only the two provider failures were written, both cancelled");
});

test("settlement credits once: a replay, a second cron and a concurrent webhook never extend twice", async () => {
  const { db, tenant, events } = await platform();
  const net = fakeAutoLaris();
  const created = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
  const id = created.ok ? created.value.id : "";
  const before = tenant().cache_version;
  const [one, two] = await Promise.all([settleInvoice(db, id, "advice", NOW), settleInvoice(db, id, "advice", NOW)]);
  assert.deepEqual([one, two].sort(), ["already-paid", "credited"]);
  assert.equal(await settleInvoice(db, id, "advice", new Date(NOW.getTime() + 60_000)), "already-paid");
  assert.equal(tenant().subscription_ends_at, "2026-12-20T03:00:00.000Z", "now + 30 days");
  assert.equal(tenant().grace_ends_at, "2026-12-22T03:00:00.000Z", "+ 48 hours");
  assert.equal(tenant().cache_version, before + 1);
  assert.equal(events("subscription_paid").length, 1);
  assert.equal(tenant("t-b").subscription_ends_at, null, "another store is untouched");
});

test("early renewal keeps every remaining day; a lapsed store restarts from now", async () => {
  const { db, tenant } = await platform();
  const net = fakeAutoLaris();
  db.sqlite.exec("UPDATE tenants SET subscription_ends_at = '2026-11-30T03:00:00.000Z', grace_ends_at = '2026-12-02T03:00:00.000Z' WHERE id = 't-a'");
  const renewal = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "3m", channel: "QRIS", customer }, NOW, net.fetcher);
  await settleInvoice(db, renewal.ok ? renewal.value.id : "", "advice", NOW);
  assert.equal(tenant().subscription_ends_at, "2027-02-28T03:00:00.000Z", "10 days left + 90");
  assert.equal(tenant().grace_ends_at, "2027-03-02T03:00:00.000Z");
  db.sqlite.exec("UPDATE tenants SET subscription_ends_at = '2026-10-01T00:00:00.000Z', grace_ends_at = '2026-10-03T00:00:00.000Z' WHERE id = 't-b'");
  const lapsed = await createInvoice(db, ENV, { tenantId: "t-b", cycle: "12m", channel: "VABCA", customer }, NOW, net.fetcher);
  await settleInvoice(db, lapsed.ok ? lapsed.value.id : "", "advice", NOW);
  assert.equal(tenant("t-b").subscription_ends_at, "2027-11-20T03:00:00.000Z", "now + 365 days");
});

test("only an explicit Advice settlement credits: PENDING waits, a generic SUCCESS is evidence only", async () => {
  const { db, tenant } = await platform();
  const created = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, fakeAutoLaris().fetcher);
  const invoice = created.ok ? created.value : null!;
  const previous = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => void logged.push(args[0]);
  try {
    assert.equal(await withGlobalFetch(fakeAutoLaris({ advice: { rc: "02", ket: "PENDING" } }).fetcher, () => checkInvoice(db, ENV, invoice, NOW)), "pending");
    assert.equal(await withGlobalFetch(fakeAutoLaris({ advice: { rc: "00", ket: "SUCCESS" } }).fetcher, () => checkInvoice(db, ENV, invoice, NOW)), "unproven");
    assert.equal(tenant().subscription_ends_at, null);
    assert.ok(logged.includes("platform-billing-advice-unproven"));
    const paid = fakeAutoLaris({ advice: { rc: "00", ket: "PAID" } });
    assert.equal(await withGlobalFetch(paid.fetcher, () => checkInvoice(db, ENV, invoice, NOW)), "credited");
    assert.equal(paid.calls[0].body!.transaction_id, invoice.provider_trx_id, "Advice is asked by the provider transaction id");
    assert.equal(paid.calls[0].auth, "Bearer platform-key");
  } finally {
    console.error = previous;
  }
  assert.equal(tenant().subscription_ends_at, "2026-12-20T03:00:00.000Z");
});

test("the cron leg checks open and late instructions, credits a paid one, and expires stale pending ones", async () => {
  const { db, tenant } = await platform();
  const net = fakeAutoLaris();
  const first = await createInvoice(db, ENV, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
  // Replaced by a second instruction, but paid late: Advice still finds it.
  await createInvoice(db, ENV, { tenantId: "t-a", cycle: "3m", channel: "QRIS", customer }, NOW, net.fetcher);
  const firstId = first.ok ? first.value.id : "";
  const advice = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const trx = (db.sqlite.prepare("SELECT provider_trx_id FROM subscription_invoices WHERE id = ?").get(firstId) as { provider_trx_id: string }).provider_trx_id;
    return Response.json(body.transaction_id === trx ? { rc: "00", ket: "LUNAS" } : { rc: "02", ket: "PENDING" });
  }) as typeof fetch;
  const later = new Date(NOW.getTime() + 2 * DAY);
  const polled = await withGlobalFetch(advice, () => pollOpenInvoices(db, ENV, later));
  assert.deepEqual(polled, { checked: 2, credited: 1 });
  assert.equal(tenant().subscription_ends_at, "2026-12-22T03:00:00.000Z", "credited from the settlement time");
  const states = Object.fromEntries((db.sqlite.prepare("SELECT cycle_code, status FROM subscription_invoices").all() as { cycle_code: string; status: string }[]).map((row) => [row.cycle_code, row.status]));
  assert.deepEqual(states, { "1m": "paid", "3m": "expired" });
  // Past the late-payment window it is asked once more (it was last asked inside the window), then never again.
  assert.deepEqual(await withGlobalFetch(advice, () => pollOpenInvoices(db, ENV, new Date(NOW.getTime() + 5 * DAY))), { checked: 1, credited: 0 });
  assert.deepEqual(await withGlobalFetch(advice, () => pollOpenInvoices(db, ENV, new Date(NOW.getTime() + 6 * DAY))), { checked: 0, credited: 0 });
});

test("R4 review: a bounded run rotates by last check, so an old backlog never starves a late payment", async () => {
  const { db, tenant } = await platform();
  const net = fakeAutoLaris();
  // Three open instructions on three stores; the run checks one at a time.
  db.sqlite.exec("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES ('t-c', 'toko-c', 'c@example.test', 'active', '2026-11-16')");
  const ids: string[] = [];
  for (const id of ["t-a", "t-b", "t-c"]) {
    const created = await createInvoice(db, ENV, { tenantId: id, cycle: "1m", channel: "QRIS", customer }, NOW, net.fetcher);
    ids.push(created.ok ? created.value.id : "");
  }
  const lastPaid = (db.sqlite.prepare("SELECT provider_trx_id FROM subscription_invoices WHERE id = ?").get(ids[2]) as { provider_trx_id: string }).provider_trx_id;
  const advice = (async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(JSON.parse(String(init?.body)).transaction_id === lastPaid ? { rc: "00", ket: "PAID" } : { rc: "02", ket: "PENDING" })) as typeof fetch;
  for (let minute = 1; minute <= 3; minute += 1) {
    await withGlobalFetch(advice, () => pollOpenInvoices(db, ENV, new Date(NOW.getTime() + minute * 60_000), { limit: 1 }));
  }
  assert.ok(tenant("t-c").subscription_ends_at, "the newest instruction was reached within three bounded runs");
});

test("BILL-7 grant: needs a reason, stacks like a renewal, is audited, and refuses an inactive store", async () => {
  const { db, tenant, events } = await platform();
  assert.equal((await grantSubscription(db, { tenantId: "t-a", days: 30, reason: "", actor: "pu_1" }, NOW)).ok, false);
  assert.equal((await grantSubscription(db, { tenantId: "t-a", days: 0, reason: "pilot Saraku", actor: "pu_1" }, NOW)).ok, false);
  const granted = await grantSubscription(db, { tenantId: "t-a", days: 30, reason: "pilot Saraku", actor: "pu_1" }, NOW);
  assert.ok(granted.ok);
  assert.equal(tenant().subscription_ends_at, "2026-12-20T03:00:00.000Z");
  await grantSubscription(db, { tenantId: "t-a", days: 5, reason: "kompensasi gangguan", actor: "pu_1" }, NOW);
  assert.equal(tenant().subscription_ends_at, "2026-12-25T03:00:00.000Z");
  const audit = events("subscription_granted");
  assert.equal(audit.length, 2);
  assert.equal(audit[0].actor, "pu_1");
  assert.equal(JSON.parse(audit[0].detail_json).reason, "pilot Saraku");
  db.sqlite.exec("UPDATE tenants SET status = 'suspended' WHERE id = 't-b'");
  assert.equal((await grantSubscription(db, { tenantId: "t-b", days: 30, reason: "coba saja", actor: "pu_1" }, NOW)).ok, false);
  assert.equal(events("subscription_granted").length, 2);
});

test("API-9 webhook: a wrong token is a 404; a right one only triggers Advice, and a body claiming payment proves nothing", async () => {
  const { db, tenant } = await platform();
  const env = { ...ENV, PLATFORM_AUTOLARIS_WEBHOOK_TOKEN: "w".repeat(40) };
  const created = await createInvoice(db, env, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, fakeAutoLaris().fetcher);
  const invoice = created.ok ? created.value : null!;
  const { handleBillingWebhook } = await import("./billing.ts");
  assert.equal((await handleBillingWebhook(db, env, "x".repeat(40), { trx_id: invoice.provider_trx_id, status: "PAID" }, NOW)).status, 404);
  assert.equal((await handleBillingWebhook(db, { ...env, PLATFORM_AUTOLARIS_WEBHOOK_TOKEN: "short" }, "short", {}, NOW)).status, 404, "a short configured token is refused");
  const pending = fakeAutoLaris({ advice: { rc: "02", ket: "PENDING" } });
  const claimed = await withGlobalFetch(pending.fetcher, () => handleBillingWebhook(db, env, "w".repeat(40), { trx_id: invoice.provider_trx_id, status: "PAID", paid: true }, NOW));
  assert.deepEqual(claimed, { status: 200, checked: 1, credited: 0 });
  assert.equal(tenant().subscription_ends_at, null, "the callback body is evidence only");
  const paid = fakeAutoLaris({ advice: { rc: "00", ket: "PAID" } });
  const byReff = await withGlobalFetch(paid.fetcher, () => handleBillingWebhook(db, env, "w".repeat(40), { data: { reff_id: invoice.invoice_number } }, NOW));
  assert.deepEqual(byReff, { status: 200, checked: 1, credited: 1 });
  const replay = await withGlobalFetch(paid.fetcher, () => handleBillingWebhook(db, env, "w".repeat(40), { data: { reff_id: invoice.invoice_number } }, NOW));
  assert.equal(replay.credited, 0, "a replayed callback credits nothing");
  assert.equal(tenant().subscription_ends_at, "2026-12-20T03:00:00.000Z");
});

test("the subscription calendar names stores ending within three days and stores in grace, never the demo", async () => {
  const { db } = await platform();
  db.sqlite.exec(`UPDATE tenants SET subscription_ends_at = '2026-11-22T00:00:00.000Z', grace_ends_at = '2026-11-24T00:00:00.000Z' WHERE id = 't-a';
    UPDATE tenants SET subscription_ends_at = '2026-11-19T12:00:00.000Z', grace_ends_at = '2026-11-21T12:00:00.000Z' WHERE id = 't-b';
    INSERT INTO tenants (id, slug, owner_email, status, is_demo, subscription_ends_at, grace_ends_at, created_at)
      VALUES ('t-demo', 'demo', 'demo@example.test', 'active', 1, '2026-11-21T00:00:00.000Z', '2026-11-23T00:00:00.000Z', '2026-11-16');`);
  const { subscriptionCalendar } = await import("./billing.ts");
  const calendar = await subscriptionCalendar(db, NOW);
  assert.deepEqual(calendar.ending.map((row) => row.slug), ["toko-a"]);
  assert.deepEqual(calendar.grace.map((row) => row.slug), ["toko-b"]);
});

test("billing observability: createInvoice, webhook and Advice settlement emit structured logs without secrets or PII", async () => {
  const { db } = await platform();
  const token = "secret_webhook_token_12345678901234567890";
  const env = { ...ENV, PLATFORM_AUTOLARIS_WEBHOOK_TOKEN: token };
  const logs: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const originalInfo = console.info;
  console.info = (tag?: unknown, payload?: unknown) => {
    if (typeof tag === "string" && payload && typeof payload === "object") {
      logs.push({ tag, payload: payload as Record<string, unknown> });
    }
  };
  try {
    const created = await createInvoice(db, env, { tenantId: "t-a", cycle: "1m", channel: "QRIS", customer }, NOW, fakeAutoLaris().fetcher);
    assert.ok(created.ok);
    const { handleBillingWebhook } = await import("./billing.ts");
    const paid = fakeAutoLaris({ advice: { rc: "00", ket: "PAID" } });
    await withGlobalFetch(paid.fetcher, () =>
      handleBillingWebhook(db, env, token, { event: "payment", data: { reff_id: created.value.invoice_number, payer_phone: "6281111111111" } }, NOW),
    );
  } finally {
    console.info = originalInfo;
  }
  const createdLog = logs.find((entry) => entry.tag === "platform-billing-invoice-created");
  const adviceLog = logs.find((entry) => entry.tag === "platform-billing-advice-paid");
  const webhookLog = logs.find((entry) => entry.tag === "platform-billing-webhook");
  assert.ok(createdLog, "createInvoice emits invoice math log");
  assert.equal(createdLog.payload.channel, "QRIS");
  assert.equal(createdLog.payload.billed, 165_390);
  assert.equal(typeof createdLog.payload.shortfall, "number");
  assert.ok(adviceLog, "Advice paid emits exact provider code and status");
  assert.equal(adviceLog.payload.code, "00");
  assert.equal(adviceLog.payload.status, "PAID");
  assert.ok(webhookLog, "webhook emits matched status and payload key names");
  assert.equal(webhookLog.payload.matched, true);
  assert.deepEqual(webhookLog.payload.keys, ["event", "data"]);
  assert.deepEqual(webhookLog.payload.data_keys, ["reff_id", "payer_phone"]);
  const serialized = JSON.stringify(logs);
  assert.doesNotMatch(serialized, new RegExp(`${token}|6281111111111|owner@`), "no webhook token or PII in logs");
});

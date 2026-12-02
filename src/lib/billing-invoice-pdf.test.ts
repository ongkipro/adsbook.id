import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { buildBillingInvoicePdf } from "./billing-invoice-pdf.ts";
import { ensureControlPlane } from "../platform/control-plane.ts";
import { createSqliteD1 } from "../platform/testing/sqlite-d1.ts";
import { GET as getInvoicePdf } from "../pages/api/admin/billing/[id]/invoice.pdf.ts";

test("buildBillingInvoicePdf outputs a valid PDF 1.4 document with invoice details and escaped text", () => {
  const bytes = buildBillingInvoicePdf({
    invoiceNumber: "ADB-20261202-TEST01",
    cycleLabel: "1 Tahun",
    days: 365,
    amountIdr: 1_490_000,
    vatIdr: 163_900,
    vatLabel: "PPN 11%",
    adminFeeIdr: 0,
    totalIdr: 1_653_900,
    channelLabel: "QRIS",
    issuedAtWib: "2 Des 2026, 15.00 WIB",
    paidAtWib: "2 Des 2026, 15.05 WIB",
    storeName: "Toko (Berkah) \\ Jaya",
    storeHost: "berkah.adsbook.my.id",
    ownerName: "Budi Santoso",
    ownerEmail: "budi@example.test",
  });

  const text = new TextDecoder("latin1").decode(bytes);
  assert.ok(text.startsWith("%PDF-1.4\n"), "starts with PDF 1.4 header");
  assert.ok(text.endsWith("%%EOF\n"), "ends with EOF marker");
  assert.match(text, /xref\n0 7\n0000000000 65535 f \n/, "contains valid 6-object xref table");
  assert.match(text, /ADB-20261202-TEST01/, "contains invoice number");
  assert.match(text, /LUNAS/, "contains paid stamp");
  assert.match(text, /PPN 11%/, "contains VAT label");
  assert.match(text, /1\.653\.900/, "contains formatted total");
  assert.match(text, /Toko \\\(Berkah\\\) \\\\ Jaya/, "escapes parentheses and backslashes");
});

test("buildBillingInvoicePdf marks demo invoices with CONTOH DEMO stamp", () => {
  const bytes = buildBillingInvoicePdf({
    invoiceNumber: "ADB-DEMO-202601",
    cycleLabel: "1 Tahun",
    days: 365,
    amountIdr: 1_490_000,
    vatIdr: 163_900,
    vatLabel: "PPN 11%",
    adminFeeIdr: 0,
    totalIdr: 1_653_900,
    channelLabel: "QRIS",
    issuedAtWib: "1 Jan 2026, 10.00 WIB",
    paidAtWib: "1 Jan 2026, 10.02 WIB",
    storeName: "Toko Demo",
    storeHost: "demo.adsbook.my.id",
    demo: true,
  });

  const text = new TextDecoder("latin1").decode(bytes);
  assert.match(text, /CONTOH DEMO/);
  assert.doesNotMatch(text, /\(LUNAS\) Tj/);
});

test("GET /api/admin/billing/:id/invoice.pdf enforces tenant isolation, paid-only status, and demo parity", async () => {
  const dir = new URL("../platform/migrations/", import.meta.url);
  const chain = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));
  const db = createSqliteD1();
  await ensureControlPlane(db, chain);
  db.sqlite
    .prepare(
      "INSERT INTO tenants (id, slug, store_name, owner_email, status, created_at) VALUES ('t-a', 'toko-a', 'Toko A', 'a@example.test', 'active', '2026-11-16')",
    )
    .run();
  db.sqlite
    .prepare(
      "INSERT INTO tenants (id, slug, store_name, owner_email, status, created_at) VALUES ('t-b', 'toko-b', 'Toko B', 'b@example.test', 'active', '2026-11-16')",
    )
    .run();
  db.sqlite
    .prepare(
      `INSERT INTO subscription_invoices
        (id, tenant_id, invoice_number, cycle_code, days, amount_idr, vat_idr, total_idr, channel_code, status, expires_at, paid_at, created_at)
       VALUES
        ('inv-paid', 't-a', 'ADB-20261202-PAID01', '12m', 365, 1490000, 163900, 1653900, 'QRIS', 'paid', '2026-12-03T03:00:00Z', '2026-12-02T03:05:00Z', '2026-12-02T03:00:00Z'),
        ('inv-open', 't-a', 'ADB-20261202-OPEN01', '1m', 30, 149000, 16390, 165390, 'VABCA', 'pending', '2026-12-03T03:00:00Z', NULL, '2026-12-02T03:00:00Z')`,
    )
    .run();

  const makeLocals = (tenantId: string, isDemo = false) =>
    ({
      runtimeEnv: { PLATFORM_DB: db },
      tenantContext: { tenantId, isDemo, primaryHost: `${tenantId}.adsbook.my.id`, host: `${tenantId}.adsbook.my.id` },
      tenant: { slug: tenantId, name: tenantId === "t-a" ? "Toko A" : "Toko B" },
      admin: { role: "owner", username: "owner", readOnly: false },
    }) as unknown as App.Locals;

  // 1. Owner of Tenant A downloads their paid invoice PDF -> 200 application/pdf
  const ok = await getInvoicePdf({ params: { id: "inv-paid" }, locals: makeLocals("t-a") } as unknown as Parameters<typeof getInvoicePdf>[0]);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "application/pdf");
  assert.match(ok.headers.get("content-disposition") ?? "", /Invoice-adsbook-ADB-20261202-PAID01\.pdf/);
  const okText = new TextDecoder("latin1").decode(new Uint8Array(await ok.arrayBuffer()));
  assert.ok(okText.startsWith("%PDF-1.4\n"));
  assert.match(okText, /ADB-20261202-PAID01/);

  // 2. Tenant B requesting Tenant A's invoice ID -> 404 (cross-tenant isolation, ADR-039)
  const cross = await getInvoicePdf({ params: { id: "inv-paid" }, locals: makeLocals("t-b") } as unknown as Parameters<typeof getInvoicePdf>[0]);
  assert.equal(cross.status, 404);

  // 3. Tenant A requesting an unpaid pending invoice -> 409 INVOICE_NOT_PAID
  const unpaid = await getInvoicePdf({ params: { id: "inv-open" }, locals: makeLocals("t-a") } as unknown as Parameters<typeof getInvoicePdf>[0]);
  assert.equal(unpaid.status, 409);
  assert.equal(((await unpaid.json()) as { code?: string }).code, "INVOICE_NOT_PAID");

  // 4. Demo store static sample PDF -> 200 application/pdf with CONTOH DEMO
  const demo = await getInvoicePdf({ params: { id: "demo-sample" }, locals: makeLocals("t-a", true) } as unknown as Parameters<typeof getInvoicePdf>[0]);
  assert.equal(demo.status, 200);
  assert.equal(demo.headers.get("content-type"), "application/pdf");
  const demoText = new TextDecoder("latin1").decode(new Uint8Array(await demo.arrayBuffer()));
  assert.match(demoText, /CONTOH DEMO/);
});

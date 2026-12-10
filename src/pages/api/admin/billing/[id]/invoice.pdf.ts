import type { APIRoute } from "astro";
import { jsonError } from "../../../../../lib/api.ts";
import { buildBillingInvoicePdf } from "../../../../../lib/billing-invoice-pdf.ts";
import { BILLING_CYCLES, loadInvoice, VAT_LABEL } from "../../../../../platform/billing.ts";
import { billingContext } from "../index.ts";

export const prerender = false;

const CHANNEL_LABELS: Record<string, string> = {
  QRIS: "QRIS",
  VABCA: "Virtual Account BCA",
  VAMANDIRI: "Virtual Account Mandiri",
  VABNI: "Virtual Account BNI",
  VABRI: "Virtual Account BRI",
  VAPERMATA: "Virtual Account Permata",
};

const formatWib = (iso: string | null) =>
  iso
    ? `${new Intl.DateTimeFormat("id-ID", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      }).format(new Date(iso))} WIB`
    : "-";

/**
 * GET /api/admin/billing/:id/invoice.pdf
 * Downloads an official A4 PDF receipt for one settled ("paid") subscription
 * invoice owned by the active tenant. Strictly tenant-scoped (ADR-039).
 */
export const GET: APIRoute = async ({ params, locals }) => {
  const ctx = await billingContext(locals);
  if (!ctx) return jsonError("Langganan belum tersedia.", 503);

  const invoiceId = String(params.id ?? "").trim();
  if (!invoiceId) return jsonError("Tagihan tidak ditemukan.", 404);

  // Demo store 1:1 parity: serve a static sample PDF without touching provider or DB writes.
  if (locals.tenantContext?.isDemo && invoiceId === "demo-sample") {
    const cycle = BILLING_CYCLES["12m"];
    const vat = Math.round(cycle.amountIdr * 0.11);
    const pdf = buildBillingInvoicePdf({
      invoiceNumber: "ADB-DEMO-202601",
      cycleLabel: cycle.label,
      days: cycle.days,
      amountIdr: cycle.amountIdr,
      vatIdr: vat,
      vatLabel: VAT_LABEL,
      adminFeeIdr: 0,
      totalIdr: cycle.amountIdr + vat,
      channelLabel: "QRIS",
      issuedAtWib: "1 Jan 2026, 10.00 WIB",
      paidAtWib: "1 Jan 2026, 10.02 WIB",
      storeName: locals.tenant?.name || "Toko Contoh adsbook.id",
      storeHost: locals.tenantContext.primaryHost || locals.tenantContext.host || "demo.adsbook.my.id",
      ownerName: "Pemilik Toko Demo",
      ownerEmail: "demo@adsbook.id",
      demo: true,
    });
    return new Response(Buffer.from(pdf), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="Invoice-adsbook-DEMO-SAMPLE.pdf"',
        "Cache-Control": "private, no-store",
      },
    });
  }

  const invoice = await loadInvoice(ctx.platformDb, ctx.tenantId, invoiceId);
  if (!invoice) return jsonError("Tagihan tidak ditemukan.", 404);

  if (invoice.status !== "paid") {
    return jsonError("Invoice PDF hanya tersedia untuk tagihan yang sudah lunas.", 409, {
      code: "INVOICE_NOT_PAID",
    });
  }

  const tenant = await ctx.platformDb
    .prepare("SELECT store_name, slug, custom_domain, owner_full_name, owner_email FROM tenants WHERE id = ?")
    .bind(ctx.tenantId)
    .first<{
      store_name: string | null;
      slug: string;
      custom_domain: string | null;
      owner_full_name: string | null;
      owner_email: string | null;
    }>()
    .catch(() => null);

  // BILL-8: a discounted invoice names its voucher; an older row (NULL columns) renders as before.
  const voucher = invoice.voucher_redemption_id
    ? await ctx.platformDb
        .prepare("SELECT v.code FROM voucher_redemptions r JOIN signup_vouchers v ON v.id = r.voucher_id WHERE r.id = ?")
        .bind(invoice.voucher_redemption_id)
        .first<{ code: string }>()
    : null;

  const cycleMeta = BILLING_CYCLES[invoice.cycle_code as keyof typeof BILLING_CYCLES];
  const adminFeeIdr = Math.max(0, invoice.total_idr - invoice.amount_idr - invoice.vat_idr);
  const storeHost =
    tenant?.custom_domain ||
    locals.tenantContext?.primaryHost ||
    locals.tenantContext?.host ||
    `${tenant?.slug ?? locals.tenant?.slug ?? "toko"}.adsbook.my.id`;

  const pdf = buildBillingInvoicePdf({
    invoiceNumber: invoice.invoice_number,
    cycleLabel: cycleMeta?.label ?? `${invoice.days} hari`,
    days: invoice.days,
    amountIdr: invoice.amount_idr,
    listAmountIdr: invoice.list_amount_idr,
    discountIdr: invoice.discount_idr,
    voucherCode: voucher?.code ?? null,
    vatIdr: invoice.vat_idr,
    vatLabel: VAT_LABEL,
    adminFeeIdr,
    totalIdr: invoice.total_idr,
    channelLabel: CHANNEL_LABELS[invoice.channel_code] ?? invoice.channel_code,
    issuedAtWib: formatWib(invoice.created_at),
    paidAtWib: formatWib(invoice.paid_at ?? invoice.created_at),
    storeName: tenant?.store_name || locals.tenant?.name || storeHost,
    storeHost,
    ownerName: locals.admin?.readOnly ? null : tenant?.owner_full_name ?? null,
    ownerEmail: locals.admin?.readOnly ? null : tenant?.owner_email ?? null,
    demo: Boolean(locals.tenantContext?.isDemo),
  });

  const safeFilename = invoice.invoice_number.replace(/[^A-Za-z0-9_-]/g, "");
  return new Response(Buffer.from(pdf), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="Invoice-adsbook-${safeFilename || invoice.id}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
};

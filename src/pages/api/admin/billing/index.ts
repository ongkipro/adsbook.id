import type { APIRoute } from "astro";
import { jsonError, jsonOk } from "../../../../lib/api.ts";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { tenantDatabase } from "../../../../lib/tenant-database.ts";
import {
  BILLING_CYCLES,
  billingConfigured,
  billingState,
  createInvoice,
  gatewayPhone,
  listBillingChannels,
  listInvoices,
  openVoucher,
  VAT_LABEL,
  vatIdr,
  voucherCoversCycle,
  voucherNetIdr,
  type BillingEnv,
  type CycleCode,
  type InvoiceRow,
} from "../../../../platform/billing.ts";

export const prerender = false;

/** What the seller sees of an invoice: never the platform's settlement fields. */
export const invoiceView = (row: InvoiceRow) => ({
  id: row.id,
  number: row.invoice_number,
  cycle: row.cycle_code,
  days: row.days,
  amount: row.amount_idr,
  // BILL-8: the cycle price and the voucher discount; null on an undiscounted invoice.
  listAmount: row.list_amount_idr,
  discount: row.discount_idr,
  vat: row.vat_idr,
  // What the seller was billed on top of price and PPN: the gateway fee on an
  // invoice from before ADR-043, nothing since (the platform's own cost is not theirs to see).
  adminFee: Math.max(0, row.total_idr - row.amount_idr - row.vat_idr),
  total: row.total_idr,
  channel: row.channel_code,
  qr: row.status === "pending" ? row.qr_payload : null,
  virtualAccount: row.status === "pending" ? row.virtual_account : null,
  paymentUrl: row.status === "pending" ? row.payment_url : null,
  status: row.status,
  // BILL-8: paid but held (its voucher went to another invoice; no days added).
  held: Number(row.held ?? 0) === 1,
  expiresAt: row.expires_at,
  paidAt: row.paid_at,
  createdAt: row.created_at,
});

/** PR-26: the demo store never pays — it is display-only and its subscription is not a thing. */
export const DEMO_BILLING_MESSAGE = "Ini toko contoh adsbook.id. Tidak perlu berlangganan dan tidak bisa dibayar.";

export async function billingContext(locals: App.Locals) {
  const env = (getRuntimeEnv(locals) ?? {}) as BillingEnv;
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  const tenantId = locals.tenantContext?.tenantId;
  if (!platformDb || !tenantId) return null;
  return { env, platformDb, tenantId };
}

export async function billingSummary(platformDb: D1Database, env: BillingEnv, tenantId: string) {
  const tenant = await platformDb
    .prepare("SELECT subscription_ends_at, grace_ends_at FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ subscription_ends_at: string | null; grace_ends_at: string | null }>();
  const subscriptionEndsAt = tenant?.subscription_ends_at ?? null;
  const graceEndsAt = tenant?.grace_ends_at ?? null;
  // BILL-8: while a claimed voucher is open, each eligible cycle shows (and is billed) its net price.
  const voucher = await openVoucher(platformDb, tenantId);
  return {
    state: billingState({ subscriptionEndsAt, graceEndsAt }, new Date()),
    subscriptionEndsAt,
    graceEndsAt,
    configured: billingConfigured(env),
    cycles: Object.entries(BILLING_CYCLES).map(([code, cycle]) => {
      const discounted = voucher !== null && voucherCoversCycle(voucher, code as CycleCode);
      const amount = discounted ? voucherNetIdr(cycle.amountIdr, voucher) : cycle.amountIdr;
      return { code, days: cycle.days, amount, vat: vatIdr(amount), total: amount + vatIdr(amount), label: cycle.label, listAmount: discounted ? cycle.amountIdr : null };
    }),
    voucher: voucher ? { code: voucher.code, kind: voucher.kind, value: voucher.value, openUntil: voucher.openUntil } : null,
    vatLabel: VAT_LABEL,
    invoices: (await listInvoices(platformDb, tenantId)).map(invoiceView),
  };
}

/** Static showcase channels for the demo store — zero outbound provider calls (T-41). */
const DEMO_BILLING_CHANNELS = [
  { code: "QRIS", name: "QRIS (semua e-wallet & m-banking)", fee: 0, feeType: "persen" },
  { code: "VABCA", name: "Virtual Account BCA", fee: 0, feeType: "fix" },
  { code: "VAMANDIRI", name: "Virtual Account Mandiri", fee: 0, feeType: "fix" },
  { code: "VABNI", name: "Virtual Account BNI", fee: 0, feeType: "fix" },
  { code: "VABRI", name: "Virtual Account BRI", fee: 0, feeType: "fix" },
  { code: "VAPERMATA", name: "Virtual Account Permata", fee: 0, feeType: "fix" },
];

/** UX-6: the store's subscription, the Option A cycles, live channels and invoices. */
export const GET: APIRoute = async ({ locals }) => {
  const ctx = await billingContext(locals);
  if (!ctx) return jsonError("Langganan belum tersedia.", 503);
  if (locals.tenantContext?.isDemo) {
    const summary = await billingSummary(ctx.platformDb, ctx.env, ctx.tenantId);
    const demoInvoices = summary.invoices.length > 0
      ? summary.invoices
      : [{
          id: "demo-sample",
          number: "ADB-DEMO-202601",
          cycle: "12m",
          days: BILLING_CYCLES["12m"].days,
          amount: BILLING_CYCLES["12m"].amountIdr,
          vat: vatIdr(BILLING_CYCLES["12m"].amountIdr),
          adminFee: 0,
          total: BILLING_CYCLES["12m"].amountIdr + vatIdr(BILLING_CYCLES["12m"].amountIdr),
          channel: "QRIS",
          qr: null,
          virtualAccount: null,
          paymentUrl: null,
          status: "paid" as const,
          expiresAt: "2026-01-02T03:00:00.000Z",
          paidAt: "2026-01-01T03:02:00.000Z",
          createdAt: "2026-01-01T03:00:00.000Z",
        }];
    return jsonOk({
      data: {
        ...summary,
        invoices: demoInvoices,
        state: "subscribed",
        demo: true,
        configured: false,
        channels: DEMO_BILLING_CHANNELS,
        channelError: null,
      },
    });
  }
  if (locals.admin?.readOnly) return jsonOk({ data: { ...(await billingSummary(ctx.platformDb, ctx.env, ctx.tenantId)), readOnly: true, channels: [], channelError: null } });
  let channels: { code: string; name: string; fee: number; feeType: string }[] = [];
  let channelError: string | null = null;
  if (billingConfigured(ctx.env)) {
    try {
      channels = await listBillingChannels(ctx.env);
    } catch (error) {
      channelError = error instanceof Error ? error.message : "Metode pembayaran tidak tersedia.";
    }
  }
  return jsonOk({ data: { ...(await billingSummary(ctx.platformDb, ctx.env, ctx.tenantId)), channels, channelError } });
};

/** API-9: one QRIS/VA instruction for an Option A cycle (`{ cycle, channel }`). */
export const POST: APIRoute = async ({ request, locals }) => {
  const ctx = await billingContext(locals);
  if (!ctx) return jsonError("Langganan belum tersedia.", 503);
  if (locals.tenantContext?.isDemo) return jsonError(DEMO_BILLING_MESSAGE, 403, { code: "DEMO_STORE" });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const owner = await ctx.platformDb
    .prepare("SELECT owner_email, owner_whatsapp FROM tenants WHERE id = ?")
    .bind(ctx.tenantId)
    .first<{ owner_email: string; owner_whatsapp: string | null }>();
  const db = tenantDatabase(locals);
  const [storeRow, warehouse] = await Promise.all([
    db
      ?.prepare("SELECT support_whatsapp FROM stores WHERE support_whatsapp IS NOT NULL AND support_whatsapp <> '' ORDER BY id ASC LIMIT 1")
      .first<{ support_whatsapp: string }>()
      .catch(() => null),
    db
      ?.prepare("SELECT contact_phone FROM warehouses WHERE is_active = 1 AND contact_phone IS NOT NULL AND contact_phone <> '' ORDER BY is_primary DESC, id ASC LIMIT 1")
      .first<{ contact_phone: string }>()
      .catch(() => null),
  ]);
  const phone = gatewayPhone(owner?.owner_whatsapp, storeRow?.support_whatsapp, warehouse?.contact_phone);
  if (!phone) {
    return jsonError("Isi nomor WhatsApp toko di Pengaturan → Toko & CS dulu, lalu buat tagihan lagi.", 422, { code: "PHONE_REQUIRED" });
  }
  const created = await createInvoice(ctx.platformDb, ctx.env, {
    tenantId: ctx.tenantId,
    cycle: body?.cycle,
    channel: body?.channel,
    customer: {
      name: locals.tenant?.name || locals.tenantContext?.slug || "Toko",
      email: owner?.owner_email ?? "",
      phone,
    },
  });
  if (!created.ok) return jsonError(created.error, created.status);
  return jsonOk({ message: "Tagihan dibuat. Selesaikan pembayaran sebelum batas waktunya.", data: { invoice: invoiceView(created.value), ...(await billingSummary(ctx.platformDb, ctx.env, ctx.tenantId)) } });
};

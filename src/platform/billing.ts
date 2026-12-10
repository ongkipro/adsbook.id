/**
 * Subscription billing (ADR-041, T-49, PR-31): Option A cycles, the billing
 * state of a store, and the platform's own AutoLaris rail.
 *
 * Money (ADR-043): a seller is billed the cycle price plus PPN, the same on
 * every channel; the gateway's fee comes out of the platform's share.
 *
 * Isolation (BILL-3, TEN-4): this module reads only the platform's secrets
 * (`PLATFORM_AUTOLARIS_*`) and only `PLATFORM_DB`. It never reads a tenant's
 * `stores.autolaris_api_key` and never touches a buyer's order or payment row.
 *
 * Settlement (ADR-022): a callback is evidence only. An invoice becomes paid
 * when AutoLaris Advice reports an explicit settlement for its provider
 * transaction (`AutoLarisClient.inquirePayment`, the same conservative reading
 * the stores use), or when a `platform_owner` grants days by hand (BILL-7).
 * The days are credited in the same D1 batch that marks the invoice paid, and
 * only by the settlement that won that transition (`settlement_id`), so a
 * replayed webhook, a second cron run or a double click never credits twice.
 */
import { AutoLarisClient, parseAutoLarisPaymentResponse } from "../lib/autolaris-client.ts";
import { sha256Hex } from "../lib/meta-identity.ts";
import { notifyOperator } from "./notify.ts";
import { constantTimeEqual } from "./webhook-secrets.ts";

export type CycleCode = "1m" | "3m" | "6m" | "12m";

/** Option A, per store (one store = one custom domain). Integer IDR. */
export const BILLING_CYCLES: Readonly<Record<CycleCode, { days: number; amountIdr: number; label: string }>> = {
  "1m": { days: 30, amountIdr: 149_000, label: "1 Bulan" },
  "3m": { days: 90, amountIdr: 399_000, label: "3 Bulan" },
  "6m": { days: 180, amountIdr: 759_000, label: "6 Bulan" },
  "12m": { days: 365, amountIdr: 1_490_000, label: "1 Tahun" },
};

/**
 * PPN on the cycle price, billed to the seller on top of it (ADR-043). The
 * statutory rate is 12% on a taxable base of 11/12 of the price for goods and
 * services that are not luxury (PMK 131/2024): an effective 11%. Integer IDR;
 * every cycle price is a multiple of Rp100, so nothing rounds.
 */
export const VAT_LABEL = "PPN 11%";
export function vatIdr(amountIdr: number): number {
  return Math.round((amountIdr * 12 * 11) / (12 * 100));
}

/** What a seller is billed for a cycle: its price plus PPN, the same on every channel. */
export function cycleTotalIdr(code: CycleCode): number {
  const amount = BILLING_CYCLES[code].amountIdr;
  return amount + vatIdr(amount);
}

/**
 * The gateway rounds a percentage fee by a rule it has not published, and a
 * fee step can skip one total, so a seller may be billed this much less than
 * price + PPN. Never more.
 */
export const GATEWAY_ROUNDING_IDR = 2;

export const GRACE_HOURS = 48;
/** How long one QRIS/VA instruction stays payable. */
export const INVOICE_TTL_MS = 24 * 60 * 60 * 1000;
/** An expired or replaced instruction can still be paid late; Advice keeps asking this long. */
export const LATE_PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1000;

export function isCycleCode(value: unknown): value is CycleCode {
  return typeof value === "string" && Object.hasOwn(BILLING_CYCLES, value);
}

// ── Signup voucher (BILL-8, PR-45) ──────────────────────────────────────────

/** The lowest price before PPN a voucher may leave (keeps a fixed-fee VA payable). */
export const VOUCHER_NET_FLOOR_IDR = 10_000;
/** A claimed voucher stays open this long after signup, judged when an invoice is created. */
export const VOUCHER_OPEN_DAYS = 30;

export type VoucherTerms = { kind: "percent" | "fixed_idr"; value: number; cycles: string | null };

/** Whether a voucher covers this cycle (`cycles` NULL means every cycle). */
export function voucherCoversCycle(terms: Pick<VoucherTerms, "cycles">, cycle: CycleCode): boolean {
  return !terms.cycles || terms.cycles.split(",").includes(cycle);
}

/** The discounted price before PPN: max(price − discount, Rp10.000), rounded down to Rp100. */
export function voucherNetIdr(price: number, terms: Pick<VoucherTerms, "kind" | "value">): number {
  const discounted = terms.kind === "percent" ? (price * (100 - terms.value)) / 100 : price - terms.value;
  return Math.floor(Math.max(discounted, VOUCHER_NET_FLOOR_IDR) / 100) * 100;
}

export type OpenVoucher = VoucherTerms & { redemptionId: string; code: string; claimedAt: string; openUntil: string };

/**
 * The store's redemption while it is open: unused and `now < claimed_at + 30
 * days`. Disabling the voucher or passing its claim deadline does not close a
 * redemption already claimed.
 */
export async function openVoucher(platformDb: D1Database, tenantId: string, now = new Date()): Promise<OpenVoucher | null> {
  const openMs = VOUCHER_OPEN_DAYS * 86_400_000;
  const row = await platformDb
    .prepare(
      `SELECT r.id, r.claimed_at, v.code, v.kind, v.value, v.cycles FROM voucher_redemptions r JOIN signup_vouchers v ON v.id = r.voucher_id
       WHERE r.tenant_id = ? AND r.invoice_id IS NULL AND r.claimed_at > ?`,
    )
    .bind(tenantId, new Date(now.getTime() - openMs).toISOString())
    .first<{ id: string; claimed_at: string; code: string; kind: VoucherTerms["kind"]; value: number; cycles: string | null }>();
  if (!row) return null;
  return {
    redemptionId: row.id,
    code: row.code,
    kind: row.kind,
    value: Number(row.value),
    cycles: row.cycles,
    claimedAt: row.claimed_at,
    openUntil: new Date(Date.parse(row.claimed_at) + openMs).toISOString(),
  };
}

export type BillingState = "preview" | "subscribed" | "grace" | "expired";

/** BILL-5: the state of an active store, from its two control-plane timestamps. */
export function billingState(
  tenant: { subscriptionEndsAt?: string | null; graceEndsAt?: string | null },
  now: Date,
): BillingState {
  const ends = tenant.subscriptionEndsAt ? Date.parse(tenant.subscriptionEndsAt) : NaN;
  if (!Number.isFinite(ends)) return "preview";
  const at = now.getTime();
  if (at < ends) return "subscribed";
  const grace = tenant.graceEndsAt ? Date.parse(tenant.graceEndsAt) : ends + GRACE_HOURS * 3_600_000;
  return at < grace ? "grace" : "expired";
}

/** Checkout, ad signals, AI and custom domains run only while this holds. */
export function isLive(state: BillingState): boolean {
  return state === "subscribed" || state === "grace";
}

export const BILLING_MESSAGES = {
  preview: "Toko masih Mode Preview. Aktifkan langganan di Admin → Langganan agar toko bisa menerima pesanan dan diiklankan.",
  expired: "Langganan toko sudah berakhir. Perpanjang di Admin → Langganan untuk membuka kembali pesanan; semua data toko tetap aman.",
} as const;

/** What a buyer reads in the order form of a store that is not live: no admin talk, no blame. */
export const BUYER_CLOSED_MESSAGE = "Toko ini belum menerima pesanan. Silakan hubungi penjual atau coba lagi nanti.";

/**
 * Buyer order entry points (ADR-041 §3.2) and the anonymous shipping quotes in
 * front of them. Every other public page keeps rendering, with a banner.
 */
const LIVE_ONLY_PUBLIC = new Set([
  "/api/submit-order",
  "/api/submit-middle-order",
  "/api/record-abandoned-order",
  "/api/v1/checkout",
  "/api/shipping-rates",
  "/api/shipping-options",
]);

/**
 * Admin writes that need a live subscription: claiming a custom domain, and
 * converting a lead into an order (a COD order, or a prepaid one that opens a
 * live VA/QRIS) — a store that is not live "takes no buyer order" (§3.2).
 * Editing a lead's follow-up (PATCH) stays open.
 */
function liveOnlyAdmin(path: string, method: string): boolean {
  return method === "POST" && (path === "/api/admin/domains" || path === "/api/admin/abandoned-orders");
}

export function subscriptionRefusalBody(state: BillingState) {
  const expired = state === "expired";
  return {
    success: false,
    error: expired ? BILLING_MESSAGES.expired : BILLING_MESSAGES.preview,
    code: expired ? "SUBSCRIPTION_EXPIRED" : "SUBSCRIPTION_REQUIRED",
    // The order forms show this one to the buyer; `error` stays for the seller and API clients.
    buyer_message: BUYER_CLOSED_MESSAGE,
  };
}

/** The refusal for a request a non-live store may not serve, or null. */
export function subscriptionRefusal(pathname: string, method: string, state: BillingState): Response | null {
  if (isLive(state)) return null;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const verb = method.toUpperCase();
  const blocked = LIVE_ONLY_PUBLIC.has(path) ? verb !== "GET" && verb !== "HEAD" || path.startsWith("/api/shipping-") : liveOnlyAdmin(path, verb);
  if (!blocked) return null;
  return new Response(JSON.stringify(subscriptionRefusalBody(state)), {
    status: 402,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// ── Platform AutoLaris rail ─────────────────────────────────────────────────

export type BillingEnv = Record<string, unknown> & {
  PLATFORM_AUTOLARIS_API_KEY?: unknown;
  PLATFORM_AUTOLARIS_BASE_URL?: unknown;
  PLATFORM_AUTOLARIS_WEBHOOK_TOKEN?: unknown;
  PLATFORM_SITE_URL?: unknown;
};

const DEFAULT_AUTOLARIS_BASE = "https://api-h2h.autolaris.com";

function platformRail(env: BillingEnv | null | undefined): { key: string; base: string } | null {
  const key = typeof env?.PLATFORM_AUTOLARIS_API_KEY === "string" ? env.PLATFORM_AUTOLARIS_API_KEY.trim() : "";
  if (!key) return null;
  const base = typeof env?.PLATFORM_AUTOLARIS_BASE_URL === "string" && env.PLATFORM_AUTOLARIS_BASE_URL.trim()
    ? env.PLATFORM_AUTOLARIS_BASE_URL.trim().replace(/\/+$/, "")
    : DEFAULT_AUTOLARIS_BASE;
  return { key, base };
}

export function billingConfigured(env: BillingEnv | null | undefined): boolean {
  return platformRail(env) !== null;
}

/** QRIS and bank virtual accounts only (ADR-041): no COD, no e-wallet redirect. */
export function isBillingChannel(code: string): boolean {
  return code === "QRIS" || /^VA[A-Z]{2,12}$/.test(code);
}

export type BillingChannel = { code: string; name: string; fee: number; feeType: "fix" | "persen" };

/**
 * The platform bears the gateway's fee (ADR-043), and `create_payment` adds
 * that fee on top of the amount it is asked for. So the amount asked is the
 * largest one whose total (amount + fee) does not exceed what the seller is
 * billed. A percentage fee is taken as rounded up, the largest it can be, so
 * no rounding rule the provider uses can bill the seller more. Integer maths:
 * `149000 * 0.007` is not 1043 in floating point.
 */
export function gatewayRequestAmount(totalIdr: number, channel: Pick<BillingChannel, "fee" | "feeType">): number {
  if (!Number.isFinite(channel.fee) || channel.fee < 0) return 0;
  if (channel.feeType === "fix") return totalIdr - Math.round(channel.fee);
  // `fee` is a percentage (0.7 is 0.7%), kept to six decimals and rounded up:
  // a finer rate is read as slightly dearer, never cheaper.
  const perHundredMillion = Math.ceil(channel.fee * 1_000_000 - 1e-6);
  const billed = (amount: number) => amount + Math.ceil((amount * perHundredMillion) / 100_000_000);
  let amount = Math.floor((totalIdr * 100_000_000) / (100_000_000 + perHundredMillion));
  while (amount > 0 && billed(amount) > totalIdr) amount -= 1;
  while (billed(amount + 1) <= totalIdr) amount += 1;
  return amount;
}

/** Live channel list of the platform account (`GET /api/h2h/list_payment`). */
export async function listBillingChannels(env: BillingEnv, fetcher: typeof fetch = fetch): Promise<BillingChannel[]> {
  const rail = platformRail(env);
  if (!rail) return [];
  const response = await fetcher(`${rail.base}/api/h2h/list_payment`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${rail.key}` },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await response.json().catch(() => null)) as { rc?: string; data?: unknown } | null;
  if (!response.ok || payload?.rc !== "00" || !Array.isArray(payload.data)) {
    throw new Error("Daftar metode pembayaran tidak bisa dibaca saat ini.");
  }
  return (payload.data as { channel_code?: unknown; name?: unknown; admin?: unknown; tipe_admin?: unknown }[])
    .map((row) => ({
      code: String(row.channel_code ?? "").trim().toUpperCase(),
      name: String(row.name ?? "").trim(),
      fee: Number(row.admin ?? 0) || 0,
      // Read loosely: the fee type decides what a seller is asked, and "Persen" is still a percentage.
      feeType: /^(persen|percent)/i.test(String(row.tipe_admin ?? "").trim()) ? ("persen" as const) : ("fix" as const),
    }))
    .filter((row) => row.code && isBillingChannel(row.code));
}

/** `YYYYMMDDHHMMSS` in Jakarta time, as the provider's examples show. */
export function autoLarisExpiry(at: Date): string {
  const jakarta = new Date(at.getTime() + 7 * 3_600_000).toISOString();
  return jakarta.slice(0, 19).replace(/[-:T]/g, "");
}

export type InvoiceRow = {
  id: string;
  invoice_number: string;
  tenant_id: string;
  cycle_code: CycleCode;
  days: number;
  /** The price billed before PPN: the cycle price, or its voucher net (BILL-8). */
  amount_idr: number;
  /** BILL-8: the cycle price when a voucher discounted it; NULL means no discount (and every older row). */
  list_amount_idr: number | null;
  discount_idr: number | null;
  voucher_redemption_id: string | null;
  /** PPN billed on top of the price; 0 on an invoice from before ADR-043. */
  vat_idr: number;
  /** What the gateway keeps. The platform's cost since ADR-043; billed to the seller before it. */
  admin_fee_idr: number;
  /** What the seller pays. */
  total_idr: number;
  channel_code: string;
  provider_trx_id: string | null;
  qr_payload: string | null;
  virtual_account: string | null;
  payment_url: string | null;
  status: "pending" | "paid" | "expired" | "cancelled";
  /** BILL-8: 1 when paid but held (INVOICE_HELD_SQL); only `listInvoices` reads it. */
  held?: number;
  expires_at: string;
  paid_at: string | null;
  created_at: string;
};

const INVOICE_COLUMNS = `id, invoice_number, tenant_id, cycle_code, days, amount_idr, list_amount_idr, discount_idr, voucher_redemption_id,
  vat_idr, admin_fee_idr, total_idr, channel_code, provider_trx_id, qr_payload, virtual_account, payment_url, status, expires_at, paid_at, created_at`;

/**
 * BILL-8, the one definition of a held invoice: paid, discounted, and its
 * redemption is not this invoice's (another invoice claimed it, or the row is
 * gone), so its payment credited no days. Needs `subscription_invoices i LEFT
 * JOIN voucher_redemptions r` (HELD_JOIN).
 * lazy: held never clears; the owner settles it by hand (BILL-6 grant or a
 * refund) and the row still reads held. Upgrade: record the resolution on the
 * invoice and exclude resolved rows here.
 */
export const HELD_JOIN = "LEFT JOIN voucher_redemptions r ON r.id = i.voucher_redemption_id";
export const INVOICE_HELD_SQL = "(i.status = 'paid' AND i.voucher_redemption_id IS NOT NULL AND COALESCE(r.invoice_id, '') <> i.id)";

export async function listInvoices(platformDb: D1Database, tenantId: string, limit = 20): Promise<InvoiceRow[]> {
  const columns = INVOICE_COLUMNS.split(",").map((column) => `i.${column.trim()}`).join(", ");
  return (
    await platformDb
      .prepare(
        `SELECT ${columns}, ${INVOICE_HELD_SQL} AS held FROM subscription_invoices i ${HELD_JOIN}
         WHERE i.tenant_id = ? ORDER BY i.created_at DESC, i.id DESC LIMIT ?`,
      )
      .bind(tenantId, limit)
      .all<InvoiceRow>()
  ).results;
}

export async function loadInvoice(platformDb: D1Database, tenantId: string, invoiceId: string): Promise<InvoiceRow | null> {
  return platformDb
    .prepare(`SELECT ${INVOICE_COLUMNS} FROM subscription_invoices WHERE id = ? AND tenant_id = ?`)
    .bind(invoiceId, tenantId)
    .first<InvoiceRow>();
}

function randomCode(length: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

/**
 * The number the gateway is given for an invoice: the first candidate with at
 * least eight digits, or null. Never an invented one — a made-up number is
 * someone else's.
 */
export function gatewayPhone(...candidates: (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const digits = (candidate ?? "").replace(/\D/g, "");
    if (digits.length >= 8 && digits.length <= 20) return digits;
  }
  return null;
}

export type BillingResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/**
 * One payment instruction for one cycle. The row (and its `invoice_number`,
 * the provider `reff_id`) is written before the provider call, as AutoLaris
 * requires; the provider transaction id is stored with the instruction.
 */
export async function createInvoice(
  platformDb: D1Database,
  env: BillingEnv,
  input: {
    tenantId: string;
    cycle: unknown;
    channel: unknown;
    customer: { name: string; email: string; phone: string };
  },
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<BillingResult<InvoiceRow>> {
  const rail = platformRail(env);
  if (!rail) return { ok: false, status: 503, error: "Pembayaran langganan belum tersedia. Hubungi admin adsbook.id." };
  if (!isCycleCode(input.cycle)) return { ok: false, status: 422, error: "Pilih paket langganan." };
  const channel = typeof input.channel === "string" ? input.channel.trim().toUpperCase() : "";
  let channels: BillingChannel[];
  try {
    channels = await listBillingChannels(env, fetcher);
  } catch (error) {
    return { ok: false, status: 502, error: error instanceof Error ? error.message : "Metode pembayaran tidak tersedia." };
  }
  const gateway = channels.find((row) => row.code === channel);
  if (!gateway) return { ok: false, status: 422, error: "Metode pembayaran tidak tersedia." };

  const cycle = BILLING_CYCLES[input.cycle];
  // BILL-8: an open redemption for an eligible cycle bills its net price; PPN on the net.
  const voucher = await openVoucher(platformDb, input.tenantId, now);
  const discounted = voucher && voucherCoversCycle(voucher, input.cycle) ? voucher : null;
  const amount = discounted ? voucherNetIdr(cycle.amountIdr, discounted) : cycle.amountIdr;
  const vat = vatIdr(amount);
  const billed = amount + vat;
  const requested = gatewayRequestAmount(billed, gateway);
  if (requested < 1) return { ok: false, status: 422, error: "Metode pembayaran tidak tersedia." };
  const id = `inv_${crypto.randomUUID().replace(/-/g, "")}`;
  const day = now.toISOString().slice(0, 10).replace(/-/g, "");
  const invoiceNumber = `ADB-${day}-${randomCode(8)}`;
  const expiresAt = new Date(now.getTime() + INVOICE_TTL_MS);
  await platformDb
    .prepare(
      `INSERT INTO subscription_invoices (id, invoice_number, tenant_id, cycle_code, days, amount_idr, list_amount_idr, discount_idr, voucher_redemption_id,
         vat_idr, total_idr, channel_code, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .bind(
      id, invoiceNumber, input.tenantId, input.cycle, cycle.days, amount,
      discounted ? cycle.amountIdr : null, discounted ? cycle.amountIdr - amount : null, discounted?.redemptionId ?? null,
      vat, billed, channel, expiresAt.toISOString(), now.toISOString(),
    )
    .run();

  const token = typeof env.PLATFORM_AUTOLARIS_WEBHOOK_TOKEN === "string" ? env.PLATFORM_AUTOLARIS_WEBHOOK_TOKEN.trim() : "";
  const site = typeof env.PLATFORM_SITE_URL === "string" && env.PLATFORM_SITE_URL.trim() ? env.PLATFORM_SITE_URL.trim().replace(/\/+$/, "") : "https://adsbook.id";
  try {
    const response = await fetcher(`${rail.base}/api/h2h/create_payment`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${rail.key}` },
      body: JSON.stringify({
        reff_id: invoiceNumber,
        channel_code: channel,
        customer_id: input.tenantId,
        customer_name: input.customer.name.slice(0, 80),
        customer_phone: input.customer.phone,
        customer_email: input.customer.email,
        expired: autoLarisExpiry(expiresAt),
        amount: String(requested),
        callback_url: token ? `${site}/api/platform/webhooks/autolaris/${token}` : "",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => null);
    const payment = parseAutoLarisPaymentResponse(payload, requested);
    // The provider's total is what the seller pays. It may fall short of
    // price + PPN by the rounding of a percentage fee, and never exceeds it: a
    // fee other than the one `list_payment` quoted is refused, not billed.
    const total = Math.round(payment.total);
    if (payment.amount !== requested || total > billed || total < billed - GATEWAY_ROUNDING_IDR) {
      throw new Error(`AutoLaris: nominal tidak sesuai (diminta ${requested}, total ${payment.total}, tagihan ${billed}).`);
    }
    await platformDb
      .prepare(
        `UPDATE subscription_invoices SET provider_trx_id = ?, qr_payload = ?, virtual_account = ?, payment_url = ?,
           admin_fee_idr = ?, total_idr = ? WHERE id = ?`,
      )
      .bind(payment.transactionId, payment.qr ?? null, payment.virtualAccount ?? null, payment.url ?? null, Math.round(payment.admin), total, id)
      .run();
    console.info("platform-billing-invoice-created", {
      invoice: invoiceNumber,
      channel,
      billed,
      requested,
      admin: Math.round(payment.admin),
      total,
      shortfall: billed - total,
    });
  } catch (error) {
    // lazy: an unknown outcome (timeout after the provider created it) leaves no
    // transaction id to ask Advice about; the instruction is cancelled locally and
    // a payment against it needs a manual grant. Upgrade: look it up by reff_id
    // if AutoLaris publishes such a read.
    await platformDb.prepare("UPDATE subscription_invoices SET status = 'cancelled' WHERE id = ? AND status = 'pending'").bind(id).run();
    console.error("platform-billing-create-failed", { tenant_id: input.tenantId, channel, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
    return { ok: false, status: 502, error: "Tagihan belum bisa dibuat. Coba lagi beberapa saat atau pilih metode lain." };
  }
  // One open instruction per store: older pending ones are withdrawn here, and
  // Advice keeps asking about them for LATE_PAYMENT_WINDOW_MS in case one is paid.
  await platformDb
    .prepare("UPDATE subscription_invoices SET status = 'cancelled' WHERE tenant_id = ? AND status = 'pending' AND id <> ?")
    .bind(input.tenantId, id)
    .run();
  const row = await loadInvoice(platformDb, input.tenantId, id);
  return row ? { ok: true, value: row } : { ok: false, status: 500, error: "Tagihan tidak ditemukan." };
}

/**
 * SQL for "extend from MAX(now, current end) by N days", with the 48-hour
 * grace. `?1` is now (ISO, UTC); `days` is an SQL expression. Early renewal
 * keeps every remaining day; a lapsed store restarts from now.
 */
function extendSet(days: string): string {
  const from = "MAX(?1, COALESCE(subscription_ends_at, ?1))";
  return `subscription_ends_at = strftime('%Y-%m-%dT%H:%M:%fZ', ${from}, '+' || ${days} || ' days'),
    grace_ends_at = strftime('%Y-%m-%dT%H:%M:%fZ', ${from}, '+' || ${days} || ' days', '+${GRACE_HOURS} hours'),
    cache_version = cache_version + 1`;
}

/**
 * Credit an invoice once. The invoice transition and the tenant extension are
 * one batch, and the extension is conditioned on this call's settlement id
 * being the one stored, so only the call that moved the invoice to `paid`
 * extends the store.
 *
 * BILL-8: the same batch claims the voucher redemption of a discounted
 * invoice (first paid wins), and the extension also needs "no redemption, or
 * the redemption is this invoice's". A second discounted invoice paid late is
 * `paid` (money received) but credits no days: it writes
 * `subscription_payment_held`, never `subscription_paid`, and returns `held`.
 */
export async function settleInvoice(
  platformDb: D1Database,
  invoiceId: string,
  settledBy: "advice",
  now = new Date(),
): Promise<"credited" | "held" | "already-paid" | "not-found"> {
  const settlement = crypto.randomUUID();
  const at = now.toISOString();
  // ?1 now, ?2 settlement id, ?3 how, ?4 invoice id.
  const won = "EXISTS (SELECT 1 FROM subscription_invoices WHERE id = ?4 AND settlement_id = ?2)";
  const credits = `EXISTS (SELECT 1 FROM subscription_invoices i ${HELD_JOIN} WHERE i.id = ?4 AND i.settlement_id = ?2 AND NOT ${INVOICE_HELD_SQL})`;
  const held = `EXISTS (SELECT 1 FROM subscription_invoices i ${HELD_JOIN} WHERE i.id = ?4 AND i.settlement_id = ?2 AND ${INVOICE_HELD_SQL})`;
  const results = await platformDb.batch([
    platformDb
      .prepare(
        `UPDATE subscription_invoices SET status = 'paid', paid_at = ?1, settlement_id = ?2, settled_by = ?3
         WHERE id = ?4 AND status <> 'paid' AND settlement_id IS NULL`,
      )
      .bind(at, settlement, settledBy, invoiceId),
    platformDb
      .prepare(
        `UPDATE voucher_redemptions SET invoice_id = ?4, used_at = ?1
         WHERE id = (SELECT voucher_redemption_id FROM subscription_invoices WHERE id = ?4 AND settlement_id = ?2)
           AND invoice_id IS NULL`,
      )
      .bind(at, settlement, settledBy, invoiceId),
    platformDb
      .prepare(
        `UPDATE tenants SET ${extendSet("(SELECT days FROM subscription_invoices WHERE id = ?4)")}
         WHERE id = (SELECT tenant_id FROM subscription_invoices WHERE id = ?4) AND ${won} AND ${credits}`,
      )
      .bind(at, settlement, settledBy, invoiceId),
    platformDb
      .prepare(
        `INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json)
         SELECT tenant_id, 'subscription_paid', 'platform-billing', ?1,
           json_object('invoice', invoice_number, 'cycle', cycle_code, 'days', days, 'total_idr', total_idr, 'vat_idr', vat_idr, 'channel', channel_code, 'by', ?3)
         FROM subscription_invoices WHERE id = ?4 AND settlement_id = ?2 AND ${credits}`,
      )
      .bind(at, settlement, settledBy, invoiceId),
    platformDb
      .prepare(
        `INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json)
         SELECT tenant_id, 'subscription_payment_held', 'platform-billing', ?1,
           json_object('invoice', invoice_number, 'cycle', cycle_code, 'days', days, 'total_idr', total_idr, 'vat_idr', vat_idr,
             'channel', channel_code, 'by', ?3, 'redemption', voucher_redemption_id, 'reason', 'voucher_already_used')
         FROM subscription_invoices WHERE id = ?4 AND settlement_id = ?2 AND ${held}`,
      )
      .bind(at, settlement, settledBy, invoiceId),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 1) return Number(results[4]?.meta?.changes ?? 0) === 1 ? "held" : "credited";
  return paidOutcome(platformDb, invoiceId);
}

/**
 * What an already-settled invoice reports on every later read: `held` while
 * its voucher redemption belongs to another invoice (paid, no days credited),
 * else `already-paid`; `not-found` for no such invoice.
 */
async function paidOutcome(platformDb: D1Database, invoiceId: string): Promise<"held" | "already-paid" | "not-found"> {
  const row = await platformDb
    .prepare(
      `SELECT i.id, ${INVOICE_HELD_SQL} AS held FROM subscription_invoices i ${HELD_JOIN} WHERE i.id = ?`,
    )
    .bind(invoiceId)
    .first<{ id: string; held: number }>();
  if (!row) return "not-found";
  return Number(row.held) === 1 ? "held" : "already-paid";
}

/**
 * BILL-7: a `platform_owner` grants days by hand (pilot, internal store, or a
 * payment proven outside Advice), with a reason, in one batch with its audit.
 * The caller enforces the role.
 */
export async function grantSubscription(
  platformDb: D1Database,
  input: { tenantId: string; days: unknown; reason: unknown; actor: string },
  now = new Date(),
): Promise<BillingResult<{ subscriptionEndsAt: string }>> {
  const days = Number(input.days);
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!Number.isInteger(days) || days < 1 || days > 730) return { ok: false, status: 422, error: "Jumlah hari 1–730." };
  if (reason.length < 5 || reason.length > 300) return { ok: false, status: 422, error: "Alasan wajib diisi (5–300 karakter)." };
  const at = now.toISOString();
  const results = await platformDb.batch([
    platformDb.prepare(`UPDATE tenants SET ${extendSet("?2")} WHERE id = ?3 AND status = 'active'`).bind(at, days, input.tenantId),
    platformDb
      .prepare(
        `INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json)
         SELECT id, 'subscription_granted', ?4, ?1, json_object('days', ?2, 'reason', ?5, 'ends_at', subscription_ends_at)
         FROM tenants WHERE id = ?3 AND status = 'active'`,
      )
      .bind(at, days, input.tenantId, input.actor, reason),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) return { ok: false, status: 409, error: "Hanya toko aktif yang bisa diberi langganan." };
  const row = await platformDb.prepare("SELECT subscription_ends_at FROM tenants WHERE id = ?").bind(input.tenantId).first<{ subscription_ends_at: string }>();
  return { ok: true, value: { subscriptionEndsAt: String(row?.subscription_ends_at ?? "") } };
}

export type CheckOutcome = "credited" | "held" | "already-paid" | "pending" | "unproven" | "no-transaction" | "unavailable";

/** Ask Advice about one invoice and settle it when, and only when, it says paid. */
export async function checkInvoice(platformDb: D1Database, env: BillingEnv, invoice: InvoiceRow, now = new Date()): Promise<CheckOutcome> {
  if (invoice.status === "paid") {
    const outcome = await paidOutcome(platformDb, invoice.id);
    return outcome === "not-found" ? "already-paid" : outcome;
  }
  if (!invoice.provider_trx_id) return "no-transaction";
  const rail = platformRail(env);
  if (!rail) return "unavailable";
  const inquiry = await new AutoLarisClient(rail.key, rail.base).inquirePayment(invoice.provider_trx_id);
  await platformDb.prepare("UPDATE subscription_invoices SET last_checked_at = ? WHERE id = ?").bind(now.toISOString(), invoice.id).run();
  if (inquiry.settlement === "paid") {
    const settled = await settleInvoice(platformDb, invoice.id, "advice", now);
    if (settled === "credited") {
      console.info("platform-billing-advice-paid", { invoice: invoice.invoice_number, code: inquiry.code, status: inquiry.status.slice(0, 60) });
      const tenant = await platformDb.prepare("SELECT slug FROM tenants WHERE id = ?").bind(invoice.tenant_id).first<{ slug: string }>();
      await notifyOperator(env, platformDb, { tenantId: invoice.tenant_id, slug: tenant?.slug ?? invoice.tenant_id, kind: "subscription_paid", onceKey: invoice.invoice_number });
    } else if (settled === "held") {
      // BILL-8: money received, no days credited; the owner grants or refunds by hand.
      console.error("platform-billing-payment-held", { invoice: invoice.invoice_number });
      const tenant = await platformDb.prepare("SELECT slug FROM tenants WHERE id = ?").bind(invoice.tenant_id).first<{ slug: string }>();
      await notifyOperator(env, platformDb, { tenantId: invoice.tenant_id, slug: tenant?.slug ?? invoice.tenant_id, kind: "subscription_payment_held", onceKey: invoice.invoice_number });
    }
    return settled === "not-found" ? "unavailable" : settled;
  }
  if (inquiry.settlement === "unproven") {
    // Evidence, not a transition (ADR-022): kept in the logs for the operator.
    console.error("platform-billing-advice-unproven", { invoice: invoice.invoice_number, code: inquiry.code, status: inquiry.status.slice(0, 60) });
    return "unproven";
  }
  return "pending";
}

/**
 * The cron leg and the webhook's target: open instructions, plus withdrawn or
 * expired ones still inside the late-payment window, oldest first, bounded.
 * Then pending instructions past their expiry are marked expired.
 */
export async function pollOpenInvoices(
  platformDb: D1Database,
  env: BillingEnv,
  now = new Date(),
  options: { limit?: number; tenantId?: string } = {},
): Promise<{ checked: number; credited: number }> {
  if (!billingConfigured(env)) return { checked: 0, credited: 0 };
  const lateFloor = new Date(now.getTime() - LATE_PAYMENT_WINDOW_MS).toISOString();
  const rows = (
    await platformDb
      .prepare(
        `SELECT ${INVOICE_COLUMNS} FROM subscription_invoices
         WHERE provider_trx_id IS NOT NULL AND paid_at IS NULL
           AND (status = 'pending' OR (status IN ('expired', 'cancelled') AND (
             expires_at >= ?
             -- One last look after the late window closes, so a backlog never drops an unseen payment.
             OR last_checked_at IS NULL
             OR last_checked_at < strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+${LATE_PAYMENT_WINDOW_MS / 3_600_000} hours'))))
           ${options.tenantId ? "AND tenant_id = ?" : ""}
         -- Never-asked first, then the least recently asked: a bounded run rotates through the backlog.
         ORDER BY (last_checked_at IS NULL) DESC, last_checked_at ASC, created_at ASC LIMIT ?`,
      )
      .bind(...(options.tenantId ? [lateFloor, options.tenantId, options.limit ?? 25] : [lateFloor, options.limit ?? 25]))
      .all<InvoiceRow>()
  ).results;
  let credited = 0;
  for (const row of rows) {
    try {
      if ((await checkInvoice(platformDb, env, row, now)) === "credited") credited += 1;
    } catch (error) {
      console.error("platform-billing-check-failed", { invoice: row.invoice_number, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
    }
  }
  await platformDb
    .prepare("UPDATE subscription_invoices SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
    .bind(now.toISOString())
    .run();
  return { checked: rows.length, credited };
}

/**
 * `POST /api/platform/webhooks/autolaris/<token>` (API-9). The token is the
 * platform secret, compared in constant time; a wrong one is a plain 404. The
 * body is evidence only (its contract is unpublished): it may name the
 * provider transaction or our reff_id, which narrows the Advice check;
 * otherwise the open instructions are checked, bounded. Nothing in the body
 * ever marks an invoice paid.
 */
export async function handleBillingWebhook(
  platformDb: D1Database,
  env: BillingEnv,
  token: string,
  body: unknown,
  now = new Date(),
): Promise<{ status: number; checked: number; credited: number }> {
  const expected = typeof env.PLATFORM_AUTOLARIS_WEBHOOK_TOKEN === "string" ? env.PLATFORM_AUTOLARIS_WEBHOOK_TOKEN.trim() : "";
  if (expected.length < 32 || !constantTimeEqual(await sha256Hex(token), await sha256Hex(expected))) {
    return { status: 404, checked: 0, credited: 0 };
  }
  const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const nested = fields.data && typeof fields.data === "object" ? (fields.data as Record<string, unknown>) : {};
  const keys = Object.keys(fields).slice(0, 16);
  const dataKeys = Object.keys(nested).slice(0, 16);
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = fields[key] ?? nested[key];
      if (typeof value === "string" || typeof value === "number") return String(value).trim().slice(0, 64);
    }
    return "";
  };
  const trx = pick("trx_id", "transaction_id");
  const reff = pick("reff_id");
  const target = trx || reff
    ? await platformDb
        .prepare(`SELECT ${INVOICE_COLUMNS} FROM subscription_invoices WHERE (provider_trx_id = ? AND ? <> '') OR (invoice_number = ? AND ? <> '') LIMIT 1`)
        .bind(trx, trx, reff, reff)
        .first<InvoiceRow>()
    : null;
  if (target) {
    const outcome = await checkInvoice(platformDb, env, target, now);
    const credited = outcome === "credited" ? 1 : 0;
    console.info("platform-billing-webhook", { matched: true, invoice: target.invoice_number, keys, data_keys: dataKeys, checked: 1, credited, outcome });
    return { status: 200, checked: 1, credited };
  }
  const polled = await pollOpenInvoices(platformDb, env, now, { limit: 10 });
  console.info("platform-billing-webhook", { matched: false, keys, data_keys: dataKeys, checked: polled.checked, credited: polled.credited });
  return { status: 200, ...polled };
}

/**
 * Operator notices (PR-29) for the subscription calendar, once per end date:
 * three days before it, and when a store enters its 48-hour grace. Bounded.
 */
export async function subscriptionCalendar(
  platformDb: D1Database,
  now = new Date(),
  limit = 50,
): Promise<{ ending: { tenantId: string; slug: string; endsAt: string }[]; grace: { tenantId: string; slug: string; endsAt: string }[] }> {
  const at = now.toISOString();
  const soon = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const rows = (
    await platformDb
      .prepare(
        `SELECT id, slug, subscription_ends_at, grace_ends_at FROM tenants
         WHERE status = 'active' AND is_demo = 0 AND subscription_ends_at IS NOT NULL
           AND subscription_ends_at <= ? AND grace_ends_at > ?
         ORDER BY subscription_ends_at LIMIT ?`,
      )
      .bind(soon, at, limit)
      .all<{ id: string; slug: string; subscription_ends_at: string; grace_ends_at: string }>()
  ).results;
  const ending = rows.filter((row) => row.subscription_ends_at > at).map((row) => ({ tenantId: row.id, slug: row.slug, endsAt: row.subscription_ends_at }));
  const grace = rows.filter((row) => row.subscription_ends_at <= at).map((row) => ({ tenantId: row.id, slug: row.slug, endsAt: row.subscription_ends_at }));
  return { ending, grace };
}

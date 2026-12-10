import type { APIRoute } from "astro";
import { jsonError, jsonOk } from "../../../../lib/api.ts";
import { getClientIp } from "../../../../lib/rate-limit.ts";
import { ALREADY_HAS_VOUCHER_MESSAGE, claimVoucherAtPayment, VOUCHER_UNAVAILABLE_MESSAGE } from "../../../../platform/vouchers.ts";
import { billingContext, billingSummary, DEMO_BILLING_MESSAGE } from "./index.ts";

export const prerender = false;

/**
 * BILL-8 "Claim at payment" (T-77): `{ code }` from the payment dialog. The
 * store is the request host's (`locals.tenantContext`); a tenant id in the
 * body is never read. Open in Preview and Expired states on purpose.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const ctx = await billingContext(locals);
  if (!ctx) return jsonError("Langganan belum tersedia.", 503);
  if (locals.tenantContext?.isDemo) return jsonError(DEMO_BILLING_MESSAGE, 403, { code: "DEMO_STORE" });
  const admin = locals.admin;
  if (!admin || admin.readOnly || (admin.role !== "owner" && admin.role !== "admin")) {
    return jsonError("Hanya owner atau admin toko yang bisa memakai voucher.", 403, { code: "FORBIDDEN" });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const outcome = await claimVoucherAtPayment(ctx.platformDb, {
    tenantId: ctx.tenantId,
    code: body?.code,
    actor: admin.username,
    ip: getClientIp(request.headers),
  });
  if (outcome === "rate-limited") return jsonError("Terlalu banyak percobaan. Coba lagi dalam satu jam.", 429, { code: "RATE_LIMITED" });
  if (outcome === "already-has-voucher") return jsonError(ALREADY_HAS_VOUCHER_MESSAGE, 409, { code: "ALREADY_HAS_VOUCHER" });
  if (outcome === "refused") return jsonError(VOUCHER_UNAVAILABLE_MESSAGE, 422, { code: "VOUCHER_REFUSED" });
  // The claim is committed: a failed summary read must not turn it into an error (the client reloads).
  const summary = await billingSummary(ctx.platformDb, ctx.env, ctx.tenantId).catch((error) => {
    console.error("voucher-claim-summary-failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  return jsonOk({ message: "Voucher dipakai.", data: { outcome, ...summary } });
};

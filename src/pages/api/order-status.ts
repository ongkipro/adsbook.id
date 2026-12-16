import type { APIRoute } from "astro";
import {
  createAutoLarisPaymentForOrder,
  reconcileSingleAutoLarisOrder,
  RETRYABLE_PAYMENT_STATUSES,
} from "../../lib/autolaris-payment.ts";
import { isAutoLarisCheckoutChannel } from "../../lib/autolaris-client.ts";
import { loadPublicOrderStatus, readConversionEventId, resolvePublicOrderId } from "../../lib/order-status.ts";
import { enqueuePurchaseForPaidOrder } from "../../lib/paid-order-purchase.ts";
import { checkRateLimit, getClientIp, rateLimitHeaders } from "../../lib/rate-limit.ts";
import { markDigitalAccessed, readDigitalAccess } from "../../lib/digital-access.ts";
import { tenantDatabase } from "../../lib/tenant-database.ts";
import { readTikTokCodTrigger, tiktokOrderQualifies } from "../../lib/tiktok-outbox.ts";

export const prerender = false;

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function json(data: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const body = await request.json().catch(() => null) as {
      order_pk?: unknown;
      order_id?: unknown;
      status_token?: unknown;
      retry_payment?: unknown;
      check_payment?: unknown;
      mark_digital_accessed?: unknown;
    } | null;
    const orderIdentity = String(body?.order_pk ?? body?.order_id ?? "").trim();
    const statusToken = String(body?.status_token ?? "").trim();
    const retryPayment = body?.retry_payment === true;
    const checkPayment = body?.check_payment === true;
    if (!orderIdentity || !statusToken) {
      return json(
        {
          success: false,
          error: "Parameter order_pk/order_id dan status_token wajib diisi.",
        },
        400,
      );
    }

    const database = tenantDatabase(locals);
    if (!database?.prepare) {
      return json({ success: false, error: "Database order belum tersedia." }, 503);
    }

    // The payment page polls this every minute per open tab; a retry reaches
    // the payment provider. Both are unauthenticated, so both are damped —
    // the retry far more tightly, since each one is a provider request.
    // Indonesian mobile networks put whole cities behind one CGNAT egress, so
    // the per-address ceilings are loose; the retry is additionally capped per
    // order below, which is the limit that actually protects the provider.
    const clientIp = getClientIp(request.headers);
    const rateLimit = retryPayment
      ? await checkRateLimit(database, `public-payment-retry:${clientIp}`, 30, 10 * 60_000)
      : await checkRateLimit(database, `public-order-status:${clientIp}`, 240, 60_000);
    if (!rateLimit.allowed) {
      return json(
        { success: false, error: "Terlalu banyak permintaan. Coba lagi sebentar.", code: "RATE_LIMITED" },
        429,
        rateLimitHeaders(rateLimit.remaining, rateLimit.resetAt),
      );
    }

    let orderStatus = await loadPublicOrderStatus(database, orderIdentity, statusToken);
    if (!orderStatus) {
      return json({ success: false, error: "Order tidak ditemukan." }, 404);
    }

    // A buyer holding a failed or expired instruction may ask for a new one.
    // Only that: a live or paid transaction is never touched, the channel is
    // the one the order was placed with, and the order itself must still be a
    // live, unpaid, undispatched order — a cancelled or refunded one must not
    // grow a fresh VA nobody can reconcile.
    if (
      retryPayment &&
      !orderStatus.is_paid &&
      orderStatus.status === "pending" &&
      ["pending", "unpaid"].includes(orderStatus.payment_status) &&
      orderStatus.payment &&
      !orderStatus.payment.manual_transfer &&
      RETRYABLE_PAYMENT_STATUSES.has(orderStatus.payment.status) &&
      isAutoLarisCheckoutChannel(orderStatus.payment.channel_code)
    ) {
      try {
        const orderId = await resolvePublicOrderId(database, orderIdentity, statusToken);
        if (orderId === null) throw new Error("Order pembayaran tidak ditemukan.");
        const perOrder = await checkRateLimit(database, `public-payment-retry-order:${orderId}`, 3, 10 * 60_000);
        if (!perOrder.allowed) {
          return json(
            { success: false, error: "Instruksi pembayaran baru saja dibuat ulang. Coba lagi dalam beberapa menit.", code: "RATE_LIMITED" },
            429,
            rateLimitHeaders(perOrder.remaining, perOrder.resetAt),
          );
        }
        await createAutoLarisPaymentForOrder(database, locals, {
          orderId,
          channelCode: orderStatus.payment.channel_code,
        });
      } catch (error) {
        console.error("public-payment-retry-failed", error);
      }
      orderStatus = (await loadPublicOrderStatus(database, orderIdentity, statusToken)) ?? orderStatus;
    }

    // AutoLaris sends no payment webhook (ADR-022): when the buyer clicks
    // "Cek status pembayaran" or `/payment` runs its periodic check, ask
    // AutoLaris Advice for this one order, throttled per order and per IP so
    // button-mashing or multiple tabs never flood the provider.
    let adviceOutcome: "paid" | "pending" | "unproven" | "throttled" | null = null;
    if (
      checkPayment &&
      !retryPayment &&
      !locals.tenantContext?.isDemo &&
      !orderStatus.is_paid &&
      orderStatus.status === "pending" &&
      ["pending", "unpaid"].includes(orderStatus.payment_status) &&
      orderStatus.payment &&
      !orderStatus.payment.manual_transfer &&
      ["pending", "expired"].includes(orderStatus.payment.status)
    ) {
      try {
        const orderId = await resolvePublicOrderId(database, orderIdentity, statusToken);
        if (orderId !== null) {
          const [perOrder, perIp] = await Promise.all([
            checkRateLimit(database, `public-payment-advice:${orderId}`, 1, 5_000),
            checkRateLimit(database, `public-payment-advice-ip:${clientIp}`, 60, 60_000),
          ]);
          if (!perOrder.allowed || !perIp.allowed) {
            adviceOutcome = "throttled";
          } else {
            const advice = await reconcileSingleAutoLarisOrder(database, locals, orderId);
            if (advice.settled) {
              try {
                await enqueuePurchaseForPaidOrder(database, locals, orderId);
              } catch (error) {
                console.error("public-payment-advice-purchase-failed", { orderId, error });
              }
              orderStatus = (await loadPublicOrderStatus(database, orderIdentity, statusToken)) ?? orderStatus;
            }
            if (advice.outcome === "paid" || advice.outcome === "pending" || advice.outcome === "unproven") {
              adviceOutcome = advice.outcome;
            }
          }
        }
      } catch (error) {
        console.error("public-payment-advice-failed", error);
      }
    }
    // `/thanks` fires the browser CompletePayment only when the server would
    // send one now (the seller's COD trigger included), so the two legs of
    // TikTok's dedup pair always follow one rule (tracking chapter 11 §2.3).
    const tiktokCompletePayment = tiktokOrderQualifies(
      {
        payment_method: orderStatus.payment_method,
        payment_status: orderStatus.payment_status,
        shipping_status: orderStatus.status,
      },
      await readTikTokCodTrigger(database),
    );
    // DIGITAL-PRODUCTS-SPEC §5.2/§8.1: the access link only for a paid, live digital
    // order; `mark_digital_accessed` stamps the buyer's first open (same pair, same check).
    // Best-effort: a physical buyer's status never fails on the digital read.
    let digital: Awaited<ReturnType<typeof readDigitalAccess>> = null;
    try {
      if (body?.mark_digital_accessed === true) await markDigitalAccessed(database, orderIdentity, statusToken);
      digital = await readDigitalAccess(database, orderIdentity, statusToken);
    } catch (error) {
      console.error("public-digital-access-failed", error);
    }
    return json({
      success: true,
      ...orderStatus,
      advice_outcome: adviceOutcome,
      tiktok_complete_payment: tiktokCompletePayment,
      conversion_event_id: await readConversionEventId(database, orderIdentity, statusToken),
      fulfillment_type: digital?.fulfillmentType ?? "physical",
      digital_access: digital?.access ?? null,
    });
  } catch (error) {
    console.error("public-order-status-failed", error);
    return json({ success: false, error: "Failed to fetch order status" }, 500);
  }
};

import { getRuntimeEnv } from "../../lib/env.ts";
import { platformMengantarAvailable } from "../../platform/platform-mengantar.ts";
import type { CourierRateResult } from "../../lib/mengantar-client";
import {
  captureMetaOrderContext,
  serializeMetaOrderContext,
} from "../../lib/meta-order-context";
import { hasClickId, readClickIdCookie, serializeClickIds } from "../../lib/click-ids";
import type { ResolvedShippingRates } from "../../lib/shipping-quote";
import type { APIRoute } from "astro";
import { selectQuotedRate } from "../../lib/courier-rules";
import { parseOrderSubmit } from "../../lib/order-schema";
import {
  isCodBlockedForProvince,
  loadStoreCodDisabledProvinceCodes,
} from "../../lib/form-mode";
import { buyerEmail } from "../../lib/autolaris-payment";
import {
  checkRateLimit,
  getClientIp,
  rateLimitHeaders,
} from "../../lib/rate-limit";
import { scheduleReceiverPerformanceRefresh } from "../../lib/rts-scoring";
import { scheduleOrderCreated } from "../../plugins/registry";
import { scheduleCodPurchase } from "../../lib/paid-order-purchase";
import {
  DIGITAL_PARSE_ADDRESS,
  DuplicateSubmissionError,
  isDigitalVariant,
  OrderInputError,
  persistOrder,
} from "../../lib/order-persistence";
import {
  resolveEligibleShippingRates,
  ShippingQuoteError,
} from "../../lib/shipping-quote";
import {
  createAutoLarisPaymentForOrder,
  recordFailedPaymentAttempt,
  type AutoLarisPaymentRecord,
} from "../../lib/autolaris-payment";
import { autoLarisOrderRailGap, getProviderConfig } from "../../lib/provider-config";
import { normalizePhone } from "../../lib/validation";
import { tenantDatabase } from "../../lib/tenant-database.ts";

export const prerender = false;

const json = (
  body: Record<string, unknown>,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });

export const POST: APIRoute = async ({ request, locals }) => {
  const clientIp = getClientIp(request.headers);
  const rateLimit = await checkRateLimit(
    tenantDatabase(locals),
    `submit-order:${clientIp}`,
    10,
    60_000,
  );
  if (!rateLimit.allowed) {
    return json(
      {
        success: false,
        error: "Terlalu banyak percobaan. Coba lagi sebentar.",
        code: "RATE_LIMITED",
      },
      429,
      rateLimitHeaders(rateLimit.remaining, rateLimit.resetAt),
    );
  }
  const body = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body)
    return json(
      {
        success: false,
        error: "Payload tidak valid.",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  if (String(body.website || "").trim()) {
    // Answered exactly like a generic invalid payload. Naming the control
    // that caught it tells a bot which field to leave empty next time, which
    // is the one thing a honeypot must never do. The hit stays countable
    // server-side, where the attacker cannot read it.
    console.warn('checkout-honeypot-triggered', { path: 'submit-order' });
    return json(
      {
        success: false,
        error: "Payload tidak valid.",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  // DIGITAL-PRODUCTS-SPEC §5.1: the product decides the checkout, never the
  // request. A digital variant takes no address and no courier (its columns get
  // the honest placeholder), and is never COD; `persistOrder` enforces both again.
  const variantKey = String(body.variant_id ?? "").trim().slice(0, 120);
  const lookupDatabase = tenantDatabase(locals);
  const digital = lookupDatabase?.prepare ? await isDigitalVariant(lookupDatabase, variantKey) : false;
  const parsed = parseOrderSubmit(digital ? { ...body, ...DIGITAL_PARSE_ADDRESS } : body);
  if (!parsed.success) {
    return json(
      {
        success: false,
        error: parsed.error.issues[0]?.message || "Data tidak valid",
        code: "VALIDATION_ERROR",
      },
      422,
    );
  }
  const data = parsed.data;
  if (digital && data.payment_method === "cod") {
    return json(
      {
        success: false,
        error: "Produk digital dibayar di muka: pilih QRIS, Virtual Account, atau transfer bank.",
        code: "DIGITAL_REQUIRES_PREPAID",
      },
      422,
    );
  }
  const customerPhone = normalizePhone(data.customer_phone);
  const database = tenantDatabase(locals);
  if (!database?.prepare) {
    return json(
      {
        success: false,
        error: "Database order belum tersedia.",
        code: "DATABASE_UNAVAILABLE",
      },
      503,
    );
  }
  const disabledProvinceCodes =
    await loadStoreCodDisabledProvinceCodes(database);
  if (
    isCodBlockedForProvince(
      data.payment_method,
      data.province,
      disabledProvinceCodes,
    )
  ) {
    return json(
      {
        success: false,
        error:
          "COD tidak tersedia untuk wilayah ini. Silakan pilih pembayaran online/transfer.",
        code: "COD_NOT_AVAILABLE_FOR_REGION",
      },
      422,
    );
  }
  // Manual transfer goes to the seller's own account and needs no provider.
  if (data.payment_method !== "cod" && data.payment_method !== "manual_transfer") {
    try {
      // The same readiness /api/payment-methods reports, enforced here so a
      // checkout that still offers QRIS/VA (a cached page, a direct POST) cannot
      // create an order whose payment /submit is bound to refuse.
      const [provider, store] = await Promise.all([
        getProviderConfig(database, locals).then((config) => config.autolaris),
        database
          .prepare("SELECT is_autolaris_enabled FROM stores ORDER BY id LIMIT 1")
          .first<{ is_autolaris_enabled: number | null }>(),
      ]);
      const gap = autoLarisOrderRailGap({ apiKey: provider.apiKey });
      if (gap || store?.is_autolaris_enabled === 0) {
        return json(
          {
            success: false,
            error: "Pembayaran online belum tersedia. Silakan pilih COD.",
            code: "PAYMENT_METHOD_UNAVAILABLE",
          },
          503,
        );
      }
    } catch (error) {
      console.error("submit-order-payment-config", error);
      return json(
        {
          success: false,
          error: "Pembayaran online belum dapat diverifikasi.",
          code: "PAYMENT_PROVIDER_ERROR",
        },
        503,
      );
    }
  }

  // A digital order ships nothing: no destination, courier or quote.
  let quote: ResolvedShippingRates | undefined;
  let selectedRate: CourierRateResult | undefined;
  let trustedShippingCost = 0;
  if (!digital) {
  const destinationId = String(
    body.location_id || body.destination_id || "",
  ).trim();
  const courierCode = String(body.shipment_provider_code || "").trim();
  const courierServiceId = Number(body.courier_service_id);
  const submittedShippingCost = Number(body.shipping_cost);
  if (!destinationId || destinationId.length > 120) {
    return json(
      {
        success: false,
        error: "Tujuan pengiriman tidak valid.",
        code: "VALIDATION_ERROR",
      },
      422,
    );
  }
  if (!courierCode || courierCode.length > 50) {
    return json(
      {
        success: false,
        error: "Kurir harus dipilih.",
        code: "VALIDATION_ERROR",
      },
      422,
    );
  }
  if (
    !Number.isInteger(courierServiceId) ||
    courierServiceId < 1 ||
    courierServiceId > 100
  ) {
    return json(
      {
        success: false,
        error: "Layanan kurir tidak valid.",
        code: "VALIDATION_ERROR",
      },
      422,
    );
  }
  if (!Number.isInteger(submittedShippingCost) || submittedShippingCost < 0) {
    return json(
      {
        success: false,
        error: "Biaya pengiriman tidak valid.",
        code: "VALIDATION_ERROR",
      },
      422,
    );
  }

  try {
    quote = await resolveEligibleShippingRates(database, locals, {
      destinationId,
      destinationCity: String(body.city || "").trim() || undefined,
      paymentMethod: data.payment_method,
      variantKey: data.variant_id,
      quantity: data.quantity,
    });
    selectedRate = selectQuotedRate(quote.rates, courierCode, courierServiceId);
    if (!selectedRate) {
      return json(
        {
          success: false,
          error: "Pilihan kurir sudah tidak tersedia. Muat ulang ongkir.",
          code: "SHIPPING_OPTION_INVALID",
        },
        409,
      );
    }
    // See the COD fee note in `shipping-quote.ts`. `cod_service_fee` is added
    // by `persistOrder`, so folding the provider figure in here would double it.
    trustedShippingCost = selectedRate.price;
    if (trustedShippingCost !== submittedShippingCost) {
      return json(
        {
          success: false,
          error: "Tarif ongkir berubah. Muat ulang ongkir sebelum melanjutkan.",
          code: "SHIPPING_QUOTE_CHANGED",
          shipping_cost: trustedShippingCost,
        },
        409,
      );
    }
  } catch (error) {
    const quoteError = error instanceof ShippingQuoteError ? error : null;
    if (!quoteError) console.error("submit-order-shipping-quote", error);
    return json(
      {
        success: false,
        error: quoteError?.message || "Tarif ongkir belum dapat diverifikasi.",
        code: quoteError?.code || "SHIPPING_PROVIDER_ERROR",
      },
      quoteError?.status || 502,
    );
  }
  }
  const destinationId = digital ? undefined : String(body.location_id || body.destination_id || "").trim();
  try {
    // Attribution captured at the ad landing by the middleware; kept with the
    // order so a COD sale confirmed later can be uploaded to Google Ads.
    const clickIds = readClickIdCookie(request);
    const storedClickIds = hasClickId(clickIds) ? serializeClickIds(clickIds) : undefined;
    // The browser's own Meta identity, taken at the moment of the sale. A COD
    // Purchase is confirmed hours or days later from a cron with no request of
    // its own, so `_fbp`, `_fbc`, the user agent and the client IP have to be
    // carried on the order or the server-side event goes out without them.
    const metaRequestContext = serializeMetaOrderContext(
      captureMetaOrderContext(request),
    );

    const order = await persistOrder(database, {
      submitToken: data.submit_token,
      customerName: data.customer_name.trim(),
      customerPhone,
      // One minting shape, from `buyerEmail` — the function that exists for
      // exactly this and is what the payment path already calls. Hand-rolling
      // the same string here against `request.url` instead of the configured
      // site URL produced a second host for one concept, and the guard that
      // keeps these fabricated addresses out of Meta's `em` could only know
      // about one of them.
      customerEmail:
        data.customer_email ||
        (data.payment_method !== "cod"
          ? buyerEmail(null, customerPhone, locals.tenant.siteUrl)
          : undefined),
      address: data.address,
      province: data.province,
      city: String(body.city || "")
        .trim()
        .slice(0, 120),
      district: data.district,
      postalCode: data.postal_code || undefined,
      variantKey: data.variant_id,
      quantity: data.quantity,
      shippingCost: trustedShippingCost,
      paymentMethod: data.payment_method,
      sellerBankAccountId: data.seller_bank_account_id,
      warehouseId: quote?.warehouse?.id,
      destinationAreaId: destinationId,
      courierCode: selectedRate?.courier_code,
      courierService: selectedRate?.courier_service,
      adClickIds: storedClickIds,
      metaRequestContext,
      sourcePagePath: String(body.source_page_path || "").slice(0, 500) || undefined,
    }, { platformMengantar: platformMengantarAvailable(getRuntimeEnv(locals)) });

    let payment: AutoLarisPaymentRecord | undefined;
    if (
      data.payment_method !== "cod" &&
      data.payment_method !== "manual_transfer"
    ) {
      // A provider failure here no longer marks the *order* failed. That
      // status released the reserved stock and left the buyer with no
      // instructions and no route to new ones. The order stays pending with
      // its failed transaction row, which `/api/order-status` can regenerate
      // on the buyer's request and the operator can see in the order detail.
      try {
        payment = await createAutoLarisPaymentForOrder(database, locals, {
          orderId: order.id,
          channelCode: data.payment_channel!,
        });
      } catch (error) {
        console.error("submit-order-autolaris-error", error);
        // Leave the buyer a handle: without a transaction row the public
        // status carries no channel, so `/payment` could never offer a retry
        // (A-170).
        await recordFailedPaymentAttempt(
          database,
          order,
          data.payment_channel!,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    scheduleReceiverPerformanceRefresh(
      database,
      order.orderNumber,
      customerPhone,
      locals,
    );
    scheduleOrderCreated(database, order.id, locals);
    scheduleCodPurchase(database, locals, order.id, data.payment_method);
    const paymentStatus =
      data.payment_method === "cod" ? "unpaid" : payment?.status || "pending";
    const paymentUrl = payment?.providerPaymentUrl || "";
    return json({
      success: true,
      order: {
        id: order.id,
        order_id: order.orderNumber,
        order_number: order.orderNumber,
        status_token: order.publicStatusToken,
        payment_method: data.payment_method,
        payment_status: paymentStatus,
        status: "pending",
        total_payment: payment?.totalAmount || order.totalAmount,
        shipping_cost: trustedShippingCost,
        cod_service_fee: order.codServiceFee,
        cod_service_fee_vat: order.codServiceFeeVat,
        cod_fee_bearer: order.codFeeBearer,
        seller_bank_account_id: order.sellerBankAccountId || null,
        payment_url: paymentUrl,
        fulfillment_type: digital ? "digital" : "physical",
      },
      payment: payment
        ? {
            channel_code: payment.channelCode,
            fee_bearer: payment.feeBearer,
            status: payment.status,
            amount: payment.amount,
            admin_fee: payment.adminFee,
            total_amount: payment.totalAmount,
            virtual_account: payment.virtualAccount || null,
            qr_payload: payment.qrPayload || null,
            payment_code: payment.paymentCode || null,
            payment_url: paymentUrl,
            expires_at: payment.expiresAt || null,
            error: payment.failedReason || null,
          }
        : data.payment_method === "manual_transfer"
          ? {
              channel_code: order.sellerBankCode,
              bank_name: order.sellerBankName,
              account_holder: order.sellerAccountHolder,
              virtual_account: order.sellerAccountNumber,
              manual_transfer: true,
              fee_bearer: "seller",
              status: "pending",
              amount: order.totalAmount,
              admin_fee: 0,
              total_amount: order.totalAmount,
            }
          : null,
    });
  } catch (error) {
    if (error instanceof DuplicateSubmissionError) {
      return json(
        { success: false, error: error.message, code: "DUPLICATE_SUBMIT" },
        409,
      );
    }
    if (error instanceof OrderInputError) {
      return json(
        { success: false, error: error.message, code: "VALIDATION_ERROR" },
        422,
      );
    }
    console.error("submit-order", error);
    return json(
      {
        success: false,
        error: "Gagal menyimpan pesanan.",
        code: "ORDER_PERSIST_FAILED",
      },
      500,
    );
  }
};

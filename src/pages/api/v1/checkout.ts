import { getRuntimeEnv } from "../../../lib/env.ts";
import { platformMengantarAvailable } from "../../../platform/platform-mengantar.ts";
import type { APIRoute } from 'astro';
import { captureMetaOrderContext, serializeMetaOrderContext } from '../../../lib/meta-order-context';
import { handleOptions, headlessError, headlessOk, validateHeadlessRequest } from '../../../lib/headless-api';
import { z } from 'zod';
import { parseOrderSubmit } from '../../../lib/order-schema';
import { checkRateLimit, getClientIp } from '../../../lib/rate-limit';
import { loadStoreCodDisabledProvinceCodes } from '../../../lib/form-mode';
import { isProvinceExcluded, normalizeProvinceCode } from '../../../lib/province';
import { persistOrder, DuplicateSubmissionError, OrderInputError, DIGITAL_PARSE_ADDRESS, isDigitalVariant } from '../../../lib/order-persistence';
import { resolveEligibleShippingRates } from '../../../lib/shipping-quote';
import { readClickIdCookie, hasClickId, serializeClickIds } from '../../../lib/click-ids';
import { isShippingQuoteFailure, resolveTrustedHeadlessShipping } from '../../../lib/headless-checkout';
import { createAutoLarisPaymentForOrder, recordFailedPaymentAttempt, type AutoLarisPaymentRecord } from '../../../lib/autolaris-payment';
import { getProviderConfig } from '../../../lib/provider-config';
import { scheduleOrderCreated } from '../../../plugins/registry';
import { scheduleCodPurchase } from '../../../lib/paid-order-purchase';
import { tenantDatabase } from '../../../lib/tenant-database.ts';

export const prerender = false;

export const OPTIONS = handleOptions;

export const POST: APIRoute = async ({ request, locals }) => {
  const validation = await validateHeadlessRequest(request, locals, { operation: 'checkoutCreate' });
  if (!validation.allowed) {
    return validation.errorResponse;
  }

  try {
    const clientIp = getClientIp(request.headers);
    const database = tenantDatabase(locals);
    const rateLimit = await checkRateLimit(database, `headless-checkout:${clientIp}`, 15, 60_000);
    if (!rateLimit.allowed) {
      return validation.finalize(headlessError('Terlalu banyak percobaan order. Silakan tunggu 1 menit.', 429, {
        code: 'RATE_LIMITED',
      }, validation.corsHeaders));
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return validation.finalize(headlessError('Payload JSON order tidak valid.', 400, {
        code: 'INVALID_PAYLOAD',
      }, validation.corsHeaders));
    }

    if (String(body.website || body.honeypot || '').trim()) {
      return validation.finalize(headlessError('Request ditolak.', 400, {
        code: 'HONEYPOT_TRIGGERED',
      }, validation.corsHeaders));
    }

    // Review finding 4 (DIGITAL-PRODUCTS-SPEC §5.1): a digital variant checks out
    // with contact and a prepaid rail only — no address, destination or courier.
    const digital = database?.prepare ? await isDigitalVariant(database, String(body.variant_id ?? '').trim().slice(0, 120)) : false;
    const parsed = parseOrderSubmit(digital ? { ...body, ...DIGITAL_PARSE_ADDRESS } : body);
    if (!parsed.success) {
      return validation.finalize(headlessError(parsed.error.issues[0]?.message || 'Data order tidak valid.', 422, {
        code: 'VALIDATION_ERROR',
        errors: z.formatError(parsed.error),
      }, validation.corsHeaders));
    }

    const data = parsed.data;
    if (digital && data.payment_method === 'cod') {
      return validation.finalize(headlessError('Produk digital dibayar di muka: gunakan QRIS, Virtual Account, atau transfer bank.', 422, {
        code: 'DIGITAL_REQUIRES_PREPAID',
      }, validation.corsHeaders));
    }
    if (!database?.prepare) {
      return validation.finalize(headlessError('Database order belum dikonfigurasi.', 503, {
        code: 'DATABASE_UNAVAILABLE',
      }, validation.corsHeaders));
    }

    const disabledProvinceCodes = await loadStoreCodDisabledProvinceCodes(database);
    const provinceCode = normalizeProvinceCode(data.province);
    if (data.payment_method === 'cod' && (!provinceCode || isProvinceExcluded(provinceCode, disabledProvinceCodes))) {
      return validation.finalize(headlessError('COD tidak tersedia untuk wilayah tujuan ini. Silakan gunakan pembayaran transfer/online.', 422, {
        code: 'COD_DISABLED_FOR_REGION',
      }, validation.corsHeaders));
    }

    // QRIS/VA need a provider to issue the instruction. Without this an API
    // order was stored with no payment row and no way for the buyer to pay.
    // The store's own switch counts as much as the key: `/api/submit-order`
    // refuses on it, and a configured key alone let the API keep issuing
    // payment instructions for a store that had turned AutoLaris off (PR-5).
    const providerPayment = data.payment_method === 'qris' || data.payment_method === 'bank_transfer';
    if (providerPayment) {
      const [provider, store] = await Promise.all([
        getProviderConfig(database, locals).then((config) => config.autolaris),
        database
          .prepare('SELECT is_autolaris_enabled FROM stores ORDER BY id LIMIT 1')
          .first<{ is_autolaris_enabled: number | null }>(),
      ]);
      if (!provider.apiKey || store?.is_autolaris_enabled === 0) {
        return validation.finalize(headlessError('Pembayaran online belum tersedia. Silakan pilih COD.', 503, {
          code: 'PAYMENT_METHOD_UNAVAILABLE',
        }, validation.corsHeaders));
      }
    }

    const shipping = digital
      ? { shippingCost: 0, warehouseId: undefined, destinationId: '', courierCode: undefined, courierService: undefined }
      : await resolveTrustedHeadlessShipping(body, data, (input) =>
          resolveEligibleShippingRates(database, locals, input),
        );

    const clickIds = readClickIdCookie(request);
    const storedClickIds = hasClickId(clickIds) ? serializeClickIds(clickIds) : undefined;

    // The headless caller's own request carries the buyer's Meta cookies when
    // the storefront forwards them; capture here so an API-placed order is not
    // a second-class conversion.
    // Server-to-server from a headless storefront: the caller's country is not the buyer's.
    const metaRequestContext = serializeMetaOrderContext(captureMetaOrderContext(request, { buyerDirect: false }));

    const order = await persistOrder(database, {
      submitToken: data.submit_token,
      customerName: data.customer_name.trim(),
      customerPhone: data.customer_phone,
      customerEmail: data.customer_email || undefined,
      address: data.address,
      province: data.province,
      city: String(body.city || '').trim().slice(0, 120),
      district: data.district,
      postalCode: data.postal_code || undefined,
      variantKey: data.variant_id,
      quantity: data.quantity,
      shippingCost: shipping.shippingCost,
      paymentMethod: data.payment_method,
      sellerBankAccountId: data.seller_bank_account_id,
      warehouseId: shipping.warehouseId,
      destinationAreaId: shipping.destinationId || undefined,
      courierCode: shipping.courierCode,
      courierService: shipping.courierService,
      adClickIds: storedClickIds,
      metaRequestContext,
      plainEventId: true,
      sourcePagePath: String(body.source_page_path || "").slice(0, 500) || undefined,
    }, { platformMengantar: platformMengantarAvailable(getRuntimeEnv(locals)) });
    scheduleOrderCreated(database, order.id, locals);
    scheduleCodPurchase(database, locals, order.id, data.payment_method);

    // Same contract as storefront checkout: a provider failure leaves the
    // order pending with a failed transaction row the buyer can retry from.
    let payment: AutoLarisPaymentRecord | undefined;
    if (providerPayment) {
      try {
        payment = await createAutoLarisPaymentForOrder(database, locals, {
          orderId: order.id,
          channelCode: data.payment_channel!,
        });
      } catch (error) {
        console.error('headless-checkout-autolaris-error', error);
        await recordFailedPaymentAttempt(
          database,
          order,
          data.payment_channel!,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return validation.finalize(headlessOk(
      {
        order: {
          id: order.id,
          order_number: order.orderNumber,
          public_status_token: order.publicStatusToken,
          total_amount: order.totalAmount,
          unit_price: order.unitPrice,
          cod_service_fee: order.codServiceFee,
          cod_service_fee_vat: order.codServiceFeeVat,
          cod_fee_bearer: order.codFeeBearer,
          seller_bank_name: order.sellerBankName,
          seller_account_holder: order.sellerAccountHolder,
          seller_account_number: order.sellerAccountNumber,
        },
        payment: payment
          ? {
              channel_code: payment.channelCode,
              status: payment.status,
              total_amount: payment.totalAmount,
              virtual_account: payment.virtualAccount || null,
              qr_payload: payment.qrPayload || null,
              payment_code: payment.paymentCode || null,
              payment_url: payment.providerPaymentUrl || '',
              expires_at: payment.expiresAt || null,
              error: payment.failedReason || null,
            }
          : null,
      },
      201,
      validation.corsHeaders
    ));
  } catch (error) {
    if (error instanceof DuplicateSubmissionError) {
      return validation.finalize(headlessError('Order sedang diproses atau sudah dibuat sebelumnya.', 409, {
        code: 'DUPLICATE_ORDER',
      }, validation.corsHeaders));
    }
    if (isShippingQuoteFailure(error)) {
      return validation.finalize(headlessError(error.message, error.status, {
        code: error.code,
      }, validation.corsHeaders));
    }
    if (error instanceof OrderInputError) {
      return validation.finalize(headlessError(error.message, 422, {
        code: 'ORDER_INPUT_ERROR',
      }, validation.corsHeaders));
    }
    return validation.finalize(headlessError('Gagal memproses checkout pesanan.', 500, {
      code: 'CHECKOUT_PROCESSING_ERROR',
      details: error instanceof Error ? error.message : String(error),
    }, validation.corsHeaders));
  }
};

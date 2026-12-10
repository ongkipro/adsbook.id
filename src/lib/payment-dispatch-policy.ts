const PAID_STATUSES: Record<string, true> = {
  paid: true,
  settled: true,
  success: true,
};

const VOID_PAYMENT_STATUSES: Record<string, true> = {
  cancelled: true,
  refunded: true,
  failed: true,
};

const DISPATCHABLE_SHIPPING_STATUSES: Record<string, true> = {
  pending: true,
};

export const MENGANTAR_DISPATCH_CLAIM_TTL_MS = 2 * 60 * 1000;

/** ADR-045: a push runs only on the store's own Mengantar key. */
export const MENGANTAR_KEY_REQUIRED =
  "API key Mengantar belum disimpan. Simpan API key Mengantar Anda di Profil, atau kirim di luar Mengantar.";

export type MengantarDispatchEligibilityInput = {
  paymentMethod: string;
  paymentStatus: string;
  shippingStatus: string;
  providerOrderId?: string | null;
  providerDispatchError?: string | null;
  providerDispatchClaimedAt?: string | null;
  destinationAreaId?: string | null;
  courierCode?: string | null;
  pickupAddressId?: string | null;
  fulfillmentType?: string | null;
  shippingChannel?: string | null;
  /**
   * ADR-045: whether the store's own Mengantar key is saved (`mengantarKeySaved`).
   * A push runs only on it; a warehouse can still hold a pickup id from a key
   * the store later removed, so the pickup id alone is not enough. Required,
   * so no screen can call an order pushable without asking.
   */
  mengantarKeySaved: boolean;
};

export type MengantarDispatchEligibility = {
  eligible: boolean;
  reason: string;
};

export function canDispatchOrderToMengantar(
  paymentMethod: string,
  paymentStatus: string,
  shippingStatus: string,
) {
  const status = paymentStatus.toLowerCase();
  // A COD order is dispatchable unpaid, but not once its payment is void: a
  // cancelled/refunded/failed payment is what the lifecycle calls released.
  const paymentEligible =
    (paymentMethod.toLowerCase() === "cod" && !VOID_PAYMENT_STATUSES[status]) ||
    Boolean(PAID_STATUSES[status]);
  return (
    paymentEligible &&
    Boolean(DISPATCHABLE_SHIPPING_STATUSES[shippingStatus.toLowerCase()])
  );
}

/**
 * `orders.provider_dispatch_error` prefix for a push whose outcome is unknown
 * (audit 2026-10-31 M-1). The order stays out of every push until an operator
 * has checked Mengantar and released it (`releaseUnknownMengantarDispatch`).
 */
export const DISPATCH_UNKNOWN_PREFIX = "DISPATCH_UNKNOWN:";

export const isDispatchOutcomeUnknown = (error: string | null | undefined) =>
  Boolean(error?.startsWith(DISPATCH_UNKNOWN_PREFIX));

/**
 * Follows the unknown-outcome prefix when Mengantar accepted the shipment and
 * this store failed to record it: `DISPATCH_UNKNOWN: Mengantar menerima <id>: …`.
 * Such an order is never released for a second push, only linked to its id
 * (`linkAcceptedMengantarShipment`).
 */
export const ACCEPTED_MARKER = "Mengantar menerima";

/** The Mengantar id an unknown-outcome marker carries, if the shipment was accepted. */
export function acceptedShipmentId(error: string | null | undefined) {
  if (!isDispatchOutcomeUnknown(error)) return null;
  const rest = String(error).slice(DISPATCH_UNKNOWN_PREFIX.length).trim();
  if (!rest.startsWith(`${ACCEPTED_MARKER} `)) return null;
  const match = /^(\S+): /.exec(rest.slice(ACCEPTED_MARKER.length + 1));
  return match ? match[1] : null;
}

/**
 * `provider_dispatch_error` as an operator reads it. The two internal markers
 * (a claim in flight, an unknown outcome) are words, not codes; a provider's
 * own refusal is shown as given.
 */
export function providerDispatchErrorText(error: string | null | undefined) {
  if (!error) return null;
  if (error === "DISPATCHING") return "Sedang dikirim ke Mengantar.";
  const accepted = acceptedShipmentId(error);
  if (accepted) return `Mengantar sudah menerima paket (ID ${accepted}); hasilnya belum tersimpan. Jangan push ulang.`;
  if (isDispatchOutcomeUnknown(error)) return "Hasil push belum pasti. Cek di Mengantar dulu sebelum push ulang.";
  return error;
}

export function getMengantarDispatchEligibility(
  input: MengantarDispatchEligibilityInput,
): MengantarDispatchEligibility {
  if (input.fulfillmentType === "digital") {
    return { eligible: false, reason: "Pesanan produk digital tidak dikirim lewat ekspedisi." };
  }
  if (input.shippingChannel === "external") {
    return { eligible: false, reason: "Order dikirim di luar Mengantar." };
  }
  if (input.providerOrderId?.trim()) {
    return { eligible: false, reason: "Shipment Mengantar sudah dibuat." };
  }
  if (isDispatchOutcomeUnknown(input.providerDispatchError)) {
    return {
      eligible: false,
      reason: "Hasil push sebelumnya belum pasti. Cek di Mengantar dulu, lalu izinkan push ulang.",
    };
  }
  if (input.providerDispatchError === "DISPATCHING") {
    const claimedAt = Date.parse(input.providerDispatchClaimedAt || "");
    if (
      Number.isFinite(claimedAt) &&
      claimedAt > Date.now() - MENGANTAR_DISPATCH_CLAIM_TTL_MS
    ) {
      return {
        eligible: false,
        reason: "Order sedang diproses oleh Mengantar.",
      };
    }
  }
  if (
    !DISPATCHABLE_SHIPPING_STATUSES[input.shippingStatus.toLowerCase()]
  ) {
    return {
      eligible: false,
      reason: "Status order tidak dapat dikirim ke Mengantar.",
    };
  }
  if (
    !canDispatchOrderToMengantar(
      input.paymentMethod,
      input.paymentStatus,
      input.shippingStatus,
    )
  ) {
    return {
      eligible: false,
      reason: "Pembayaran online belum lunas.",
    };
  }
  if (!input.destinationAreaId?.trim()) {
    return {
      eligible: false,
      reason: "Kecamatan tujuan belum dipilih.",
    };
  }
  if (!input.courierCode?.trim()) {
    return { eligible: false, reason: "Kurir belum dipilih." };
  }
  if (!input.mengantarKeySaved) {
    return { eligible: false, reason: MENGANTAR_KEY_REQUIRED };
  }
  if (!input.pickupAddressId?.trim()) {
    return {
      eligible: false,
      // ADR-045: on adsbook.id's rates a warehouse has no pickup address until the store saves its own key.
      reason: "Alamat pickup gudang belum terdaftar di Mengantar. Simpan API key Mengantar Anda di Profil, atau kirim di luar Mengantar.",
    };
  }
  return { eligible: true, reason: "Siap dikirim ke Mengantar." };
}


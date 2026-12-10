import { bindTestCredentialsIn } from "../platform/testing/credentials.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCityAverageFallbackRate,
  calculateCityAverageShippingRate,
} from "./shipping-fallback.ts";
import { resolveEligibleShippingRates } from "./shipping-quote.ts";

test("city shipping fallback averages valid samples and rounds to Rp1.000", () => {
  assert.equal(calculateCityAverageShippingRate([12_000, 15_500, 20_000]), 16_000);
});

test("city shipping fallback ignores invalid samples and refuses fabricated zero", () => {
  assert.equal(calculateCityAverageShippingRate([0, Number.NaN, -2_000]), 0);
  assert.equal(calculateCityAverageShippingRate([500]), 1_000);
});


test("city shipping fallback uses the internal ICO expedition contract", () => {
  assert.deepEqual(buildCityAverageFallbackRate([12_000, 15_500, 20_000]), {
    courier_code: "ICO",
    courier_service: "CITY_AVERAGE",
    price: 16_000,
    estimated_days: "Dikonfirmasi admin",
    unsupported: false,
    unsupported_cod: false,
    cod_fee: 0,
    is_fallback: true,
  });
  assert.equal(buildCityAverageFallbackRate([]), undefined);
});
function createQuoteDatabase__raw() {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (sql.includes("FROM warehouses")) {
            return {
              id: 1,
              origin_area_id: "5fc62f63f8f44b34aa4c0e0a",
              pickup_address_id: "60a7e58129a00812ab99011a",
            };
          }
          if (sql.includes("SELECT mengantar_api_key")) {
            return {
              mengantar_api_key: "qa-key",
              mengantar_base_url: "https://mengantar.example.test",
              autolaris_api_key: null,
              autolaris_base_url: null,
            };
          }
          throw new Error(`Unexpected first query: ${sql}`);
        },
        async all() {
          if (sql.includes("FROM courier_rules")) {
            return {
              success: true,
              meta: {},
              results: [
                { courier_code: "SiCepat", is_enabled: 1, is_cod_enabled: 1 },
              ],
            };
          }
          throw new Error(`Unexpected all query: ${sql}`);
        },
      };
    },
  } as unknown as D1Database;
}

test("a COD checkout quote never asks Mengantar for its COD fee", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return Response.json({
      success: true,
      data: { SiCepat: { price: 8_500, codFee: 8_324, estimate_delivery: "2" } },
    });
  };

  const quote = await resolveEligibleShippingRates(
    createQuoteDatabase(),
    {} as App.Locals,
    { destinationId: "5fc62f63f8f44b34aa4c0e0b", paymentMethod: "cod" },
  );

  // Asking would invite the provider fee into a cost that already carries this
  // store's own COD service fee — the buyer would pay for it twice.
  assert.equal(requestedUrl.includes("COD_AMOUNT"), false);
  assert.equal(quote.rates.length, 1);
  assert.equal(quote.rates[0].price, 8_500);
  assert.equal(quote.rates[0].cod_fee, 8_324);
});

test("a failed district estimate falls back to the city average for COD, never for prepaid", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const failedDestination = "5fc62f63f8f44b34aa4c0e0b";
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/address/search")) {
      return Response.json({
        success: true,
        data: [
          { _id: "5fc62f63f8f44b34aa4c0e0c", CITY_NAME: "Kota Malang" },
          { _id: "5fc62f63f8f44b34aa4c0e0d", CITY_NAME: "Kota Malang" },
        ],
      });
    }
    if (url.includes(`destination_id=${failedDestination}`)) {
      throw new TypeError("network down");
    }
    return Response.json({
      success: true,
      data: { SiCepat: { price: 12_000, estimate_delivery: "2" } },
    });
  };
  const input = { destinationId: failedDestination, destinationCity: "Kota Malang" };

  const cod = await resolveEligibleShippingRates(createQuoteDatabase(), {} as App.Locals, {
    ...input,
    paymentMethod: "cod",
  });
  assert.equal(cod.rates.length, 1);
  assert.equal(cod.rates[0].courier_code, "ICO");
  assert.equal(cod.rates[0].price, 12_000);

  await assert.rejects(
    resolveEligibleShippingRates(createQuoteDatabase(), {} as App.Locals, {
      ...input,
      paymentMethod: "manual_transfer",
    }),
  );
});

// T-48: the fixture handle carries the test credential key, like a real tenant handle.
function createQuoteDatabase(...args: Parameters<typeof createQuoteDatabase__raw>): ReturnType<typeof createQuoteDatabase__raw> {
  return bindTestCredentialsIn(createQuoteDatabase__raw(...args));
}

/**
 * ADR-045 fixtures: a store with (`ownKey`) or without its own Mengantar key, and
 * a `rate_limits` window that already holds `spent` platform calls this hour.
 */
function platformQuoteDatabase(options: { ownKey: string | null; spent?: number }) {
  const writes: string[] = [];
  let spent = options.spent ?? 0;
  const database = {
    writes,
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (sql.includes("FROM warehouses")) {
            // On the platform's rates the warehouse has its origin and no pickup address yet.
            return { id: 1, origin_area_id: "5fc62f63f8f44b34aa4c0e0a", pickup_address_id: "" };
          }
          if (sql.includes("SELECT mengantar_api_key")) {
            return { mengantar_api_key: options.ownKey, mengantar_base_url: null, autolaris_api_key: null, autolaris_base_url: null };
          }
          if (sql.includes("SELECT count FROM rate_limits")) return spent ? { count: spent } : null;
          if (sql.includes("INSERT INTO rate_limits")) {
            writes.push(sql);
            spent += 1;
            return { count: spent };
          }
          throw new Error(`Unexpected first query: ${sql}`);
        },
        async all() {
          if (sql.includes("FROM courier_rules")) {
            return { success: true, meta: {}, results: [{ courier_code: "SiCepat", is_enabled: 1, is_cod_enabled: 1 }] };
          }
          throw new Error(`Unexpected all query: ${sql}`);
        },
      };
    },
  };
  return bindTestCredentialsIn(database as unknown as D1Database & { writes: string[] });
}

const PLATFORM_LOCALS = { runtimeEnv: { PLATFORM_MENGANTAR_API_KEY: "platform-key-adsbook" } } as unknown as App.Locals;

test("ADR-045: a store without its own Mengantar key is quoted on the platform key, and each real call spends its hourly allowance", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return Response.json({ success: true, data: { SiCepat: { price: 9_000, estimate_delivery: "2" } } });
  };
  const database = platformQuoteDatabase({ ownKey: null });
  const quote = await resolveEligibleShippingRates(database, PLATFORM_LOCALS, { destinationId: "5fc62f63f8f44b34aa4c0e0b", paymentMethod: "cod" });
  assert.equal(quote.rates[0].price, 9_000);
  assert.ok(urls.length > 0 && urls.every((url) => url.includes("/api/public/platform-key-adsbook")), "priced on the platform key");
  assert.equal(database.writes.length, urls.length, "one allowance spend per real call");
});

test("ADR-045: past the store's hourly platform allowance the quote is a plain 503, and Mengantar is not called", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  let called = 0;
  globalThis.fetch = async () => { called += 1; return Response.json({ success: true, data: {} }); };
  const { PLATFORM_MENGANTAR_CALLS_PER_HOUR, PLATFORM_MENGANTAR_UNAVAILABLE } = await import("../platform/platform-mengantar.ts");
  const database = platformQuoteDatabase({ ownKey: null, spent: PLATFORM_MENGANTAR_CALLS_PER_HOUR });
  await assert.rejects(
    resolveEligibleShippingRates(database, PLATFORM_LOCALS, { destinationId: "5fc62f63f8f44b34aa4c0e0b", paymentMethod: "manual_transfer" }),
    (error: { status?: number; code?: string; message?: string }) =>
      error.status === 503 && error.code === "SHIPPING_UNAVAILABLE" && error.message === PLATFORM_MENGANTAR_UNAVAILABLE,
  );
  assert.equal(called, 0);
});

test("ADR-045: the store's own key always wins and never spends the platform allowance; with neither key there is no quote", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return Response.json({ success: true, data: { SiCepat: { price: 7_000, estimate_delivery: "2" } } });
  };
  const own = platformQuoteDatabase({ ownKey: "seller-own-key" });
  await resolveEligibleShippingRates(own, PLATFORM_LOCALS, { destinationId: "5fc62f63f8f44b34aa4c0e0b", paymentMethod: "cod" });
  assert.ok(urls.every((url) => url.includes("/api/public/seller-own-key")));
  assert.equal(own.writes.length, 0);

  await assert.rejects(
    resolveEligibleShippingRates(platformQuoteDatabase({ ownKey: null }), {} as App.Locals, { destinationId: "5fc62f63f8f44b34aa4c0e0b", paymentMethod: "cod" }),
    (error: { code?: string }) => error.code === "SHIPPING_UNAVAILABLE",
  );
});

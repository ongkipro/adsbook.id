import type { APIRoute } from "astro";
import { jsonError, jsonOk } from "../../../lib/api";
import { MengantarClient } from "../../../lib/mengantar-client";
import { getRuntimeEnv } from "../../../lib/env";
import { metered, PlatformMengantarLimitError, quoteMengantarConfig } from "../../../platform/platform-mengantar.ts";
import { tenantDatabase } from "../../../lib/tenant-database.ts";

export const prerender = false;

export const GET: APIRoute = async ({ url, locals }) => {
  const database = tenantDatabase(locals);
  if (!database) {
    return jsonError("Database belum tersedia", 503);
  }

  const action = url.searchParams.get("action");

  try {
    // ADR-045: the seller's own key, else adsbook.id's standard rates (quotes only, metered per store).
    const config = await quoteMengantarConfig(database, getRuntimeEnv(locals));
    if (!config.apiKey) {
      return jsonError(
        "Mengantar API Key belum dikonfigurasi. Silakan atur di Profil Admin & Integrasi API.",
        400,
      );
    }

    const client = new MengantarClient(config.apiKey, config.baseUrl);
    const searchAddress = metered(database, config, (keyword: string) => client.searchAddress(keyword));
    const estimateRates = metered(database, config, (input: Parameters<MengantarClient["estimateRates"]>[0]) => client.estimateRates(input));
    // Which account priced it: the checker says "tarif standar adsbook.id" when it is not the seller's own.
    const rateSource = config.source;

    if (action === "search-address") {
      const keyword = String(url.searchParams.get("keyword") || "").trim();
      if (!keyword || keyword.length < 3) return jsonOk({ data: [] });
      const results = await searchAddress(keyword);
      return jsonOk({ data: results });
    }

    if (action === "estimate") {
      const originId = String(url.searchParams.get("origin") || "").trim();
      const destinationId = String(
        url.searchParams.get("destination") || "",
      ).trim();
      const weight = Number(url.searchParams.get("weight") || 1);
      // The operator checker is the one caller allowed to ask for the COD fee.
      // Passing it on a checkout quote would bill the buyer twice: the COD
      // service fee is owned by `payment-fee-policy.ts` and charged separately.
      const rawCodAmount = Number(url.searchParams.get("cod") || 0);
      const codAmount =
        Number.isFinite(rawCodAmount) && rawCodAmount > 0
          ? Math.min(Math.round(rawCodAmount), 100_000_000)
          : undefined;

      if (!originId || !destinationId) {
        return jsonError("origin dan destination wajib diisi", 400);
      }

      const rates = await estimateRates({
        originId,
        destinationId,
        weight,
        courier: "all",
        codAmount,
      });

      return jsonOk({ data: rates, rate_source: rateSource });
    }

    return jsonError("Action tidak valid", 400);
  } catch (error) {
    if (error instanceof PlatformMengantarLimitError) return jsonError(error.message, 429);
    console.error("admin-ongkir-get", error);
    return jsonError(
      error instanceof Error
        ? error.message
        : "Terjadi kesalahan saat menghubungi Mengantar.",
      500,
    );
  }
};

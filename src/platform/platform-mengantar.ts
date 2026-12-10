/**
 * The platform's own Mengantar key as a stand-in for **quotes only** (ADR-045):
 * a seller who has not saved a Mengantar API key still gets shipping rates at
 * checkout, the admin rate checker and the kecamatan search, priced on
 * adsbook.id's account, silently (the seller is not told whose). Nothing that makes a
 * shipment ever reads it: order push, pickup registration, pickup schedule,
 * resi tracking, status sync and RTS scoring keep `getProviderConfig`, the
 * seller's own key only, because a pickup address and a shipment belong 1:1 to
 * the account that created them. A seller's own key always wins.
 *
 * The key is a Worker secret, `PLATFORM_MENGANTAR_API_KEY`, read here and
 * nowhere else (static-bans keeps every tenant provider value out of env).
 * Every real Mengantar call made with it spends a per-store hourly allowance in
 * the store's own `rate_limits`, so one busy store or a bot cannot exhaust the
 * shared account; cached answers cost nothing.
 */
import { checkRateLimit } from "../lib/rate-limit.ts";
import { DEFAULT_MENGANTAR_BASE_URL, getProviderConfig } from "../lib/provider-config.ts";

/** Real Mengantar calls a store may make on the platform key per hour (rate checks and kecamatan searches). */
export const PLATFORM_MENGANTAR_CALLS_PER_HOUR = 300;
const HOUR_MS = 60 * 60 * 1000;
const ALLOWANCE_KEY = "platform-mengantar-calls";

export const PLATFORM_MENGANTAR_UNAVAILABLE =
  "Ongkir sementara tidak tersedia. Coba lagi beberapa saat lagi.";

export type QuoteMengantarConfig = {
  apiKey: string;
  baseUrl: string;
  /** `dashboard`: the seller's own key. `platform`: the adsbook.id stand-in. `none`: neither. */
  source: "dashboard" | "platform" | "none";
};

/** The platform stand-in key from the Worker env, or "" when it is not configured. */
export function platformMengantarKey(env: unknown): string {
  const value = (env as { PLATFORM_MENGANTAR_API_KEY?: unknown } | null | undefined)?.PLATFORM_MENGANTAR_API_KEY;
  return typeof value === "string" ? value.trim() : "";
}

/** Whether a store without its own key can still be quoted (the platform key is configured). */
export function platformMengantarAvailable(env: unknown): boolean {
  return platformMengantarKey(env) !== "";
}

/**
 * The key a **quote** uses: the seller's own when saved, else the platform's.
 * Never pass this to anything that creates, schedules, tracks or scores a shipment.
 */
export async function quoteMengantarConfig(database: D1Database, env: unknown): Promise<QuoteMengantarConfig> {
  const own = (await getProviderConfig(database)).mengantar;
  if (own.apiKey) return { apiKey: own.apiKey, baseUrl: own.baseUrl, source: "dashboard" };
  const key = platformMengantarKey(env);
  return key
    ? { apiKey: key, baseUrl: DEFAULT_MENGANTAR_BASE_URL, source: "platform" }
    : { apiKey: "", baseUrl: own.baseUrl, source: "none" };
}

/**
 * Spends one call of the store's hourly platform allowance. True: make the
 * call. False: refuse it (also when the count cannot be kept: the shared
 * account is not spent blind). A seller's own key never spends here.
 */
export async function spendPlatformMengantarCall(database: D1Database, config: Pick<QuoteMengantarConfig, "source">): Promise<boolean> {
  if (config.source !== "platform") return true;
  const result = await checkRateLimit(database, ALLOWANCE_KEY, PLATFORM_MENGANTAR_CALLS_PER_HOUR, HOUR_MS, true, "closed");
  return result.allowed;
}

/** Wraps a Mengantar call so a platform-key call spends the allowance first and is refused past it. */
export function metered<A extends unknown[], R>(
  database: D1Database,
  config: Pick<QuoteMengantarConfig, "source">,
  call: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  if (config.source !== "platform") return call;
  return async (...args: A) => {
    if (!(await spendPlatformMengantarCall(database, config))) throw new PlatformMengantarLimitError();
    return call(...args);
  };
}

export class PlatformMengantarLimitError extends Error {
  constructor() {
    super(PLATFORM_MENGANTAR_UNAVAILABLE);
    this.name = "PlatformMengantarLimitError";
  }
}

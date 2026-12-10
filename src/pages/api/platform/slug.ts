import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../lib/env.ts";
import { ensureControlPlane } from "../../../platform/control-plane.ts";
import { checkSlug, suggestFreeSlugs } from "../../../platform/slugs.ts";
import { checkRateLimit, getClientIp } from "../../../lib/rate-limit.ts";

export const prerender = false;

/**
 * Checks per address per minute. The signup form debounces as the seller types
 * and needs a few a minute; nothing else does. The answer is never authority
 * (signup re-checks the slug and holds the UNIQUE key), so a refused check
 * only leaves the form's "not confirmed" hint. The store failing opens it.
 */
export const SLUG_CHECKS_PER_MINUTE = 60;

/** UX-1 live availability: free, taken, or not allowed — plus 3 free suggestions when taken/reserved. */
export const GET: APIRoute = async ({ locals, url, request }) => {
  const raw = url.searchParams.get("slug") ?? "";
  const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
  if (platformDb) {
    // The limit's table lives in the control plane: make sure it exists before the count.
    await ensureControlPlane(platformDb);
    const limit = await checkRateLimit(platformDb, `slug-check:${getClientIp(request.headers)}`, SLUG_CHECKS_PER_MINUTE, 60_000);
    if (!limit.allowed) {
      return Response.json(
        { success: false, error: "Terlalu banyak pemeriksaan alamat. Coba lagi sebentar." },
        { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))), "cache-control": "no-store" } },
      );
    }
  }
  const check = checkSlug(raw);
  if (!check.ok) {
    let suggestions: string[] = [];
    if (check.reserved && platformDb) {
      await ensureControlPlane(platformDb);
      suggestions = await suggestFreeSlugs(platformDb, raw, 3);
    }
    return Response.json({ success: true, data: { available: false, reason: check.error, suggestions } });
  }
  if (!platformDb) return Response.json({ success: false, error: "Belum tersedia." }, { status: 503 });
  await ensureControlPlane(platformDb);
  const taken = await platformDb.prepare("SELECT 1 AS yes FROM tenants WHERE slug = ?").bind(check.slug).first();
  if (!taken) {
    return Response.json({ success: true, data: { available: true, reason: "", suggestions: [] } });
  }
  const suggestions = await suggestFreeSlugs(platformDb, check.slug, 3);
  return Response.json({
    success: true,
    data: { available: false, reason: "Alamat toko ini sudah dipakai.", suggestions },
  });
};

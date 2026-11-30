import type { APIRoute } from "astro";
import { jsonError, jsonOk } from "../../../lib/api";
import { getRuntimeEnv } from "../../../lib/env.ts";
import { tenantDatabase } from "../../../lib/tenant-database.ts";
import { INSPECT_READ_ONLY_MESSAGE } from "../../../platform/inspect.ts";
import { readOwnerProfile, saveOwnerProfile, type OwnerProfileInput } from "../../../platform/owner-profile.ts";

export const prerender = false;

/**
 * Owner-only personal profile endpoint (`GET`, `PUT`).
 * Staff roles (`admin`, `customer_service`, `advertiser`) are blocked both by
 * `canAccessAdminRoute` in middleware and explicitly here.
 */
function platformDbOf(locals: App.Locals): D1Database | undefined {
  return (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
}

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.admin || locals.admin.role !== "owner") {
    return jsonError("Hanya pemilik toko (owner) yang dapat mengakses profil pemilik.", 403);
  }
  const platformDb = platformDbOf(locals);
  const tenantId = locals.tenantContext?.tenantId;
  if (!platformDb || !tenantId) {
    return jsonError("Data profil pemilik belum tersedia.", 503);
  }
  try {
    const profile = await readOwnerProfile(platformDb, tenantId);
    if (!profile) return jsonError("Profil pemilik tidak ditemukan.", 404);
    return jsonOk({ data: profile });
  } catch (error) {
    console.error("admin-owner-profile-get", error);
    return jsonError("Gagal mengambil profil pemilik.", 500);
  }
};

export const PUT: APIRoute = async ({ request, locals }) => {
  if (!locals.admin || locals.admin.role !== "owner") {
    return jsonError("Hanya pemilik toko (owner) yang dapat mengubah profil pemilik.", 403);
  }
  if (locals.admin.readOnly) {
    return jsonError(INSPECT_READ_ONLY_MESSAGE, 403);
  }
  const body = (await request.json().catch(() => null)) as OwnerProfileInput | null;
  if (!body || typeof body !== "object") {
    return jsonError("Payload tidak valid.", 400);
  }
  try {
    const result = await saveOwnerProfile(
      platformDbOf(locals),
      tenantDatabase(locals),
      locals.tenantContext?.tenantId,
      body,
    );
    if (!result.ok) {
      return jsonError(result.error, result.status, result.field ? { field: result.field } : undefined);
    }
    return jsonOk({
      message: "Profil pemilik tersimpan.",
      data: result.profile,
    });
  } catch (error) {
    console.error("admin-owner-profile-put", error);
    return jsonError("Gagal menyimpan profil pemilik.", 500);
  }
};

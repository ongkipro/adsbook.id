import type { APIRoute } from "astro";
import { getAdminCredential } from "../../../../lib/admin-credentials.ts";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { tenantDatabase } from "../../../../lib/tenant-database.ts";
import { ensureControlPlane } from "../../../../platform/control-plane.ts";
import { createMetaConnectTicket, disconnectMeta, META_CONNECT_PAGE, metaConnectOffered } from "../../../../platform/meta-connect.ts";
import { platformSiteUrl } from "../../../../platform/meta-connect-page.ts";

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/** Start "Hubungkan dengan Meta": a two-minute, one-time link to the platform host. */
export const POST: APIRoute = async ({ locals, url }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  const tenant = locals.tenantContext;
  const database = tenantDatabase(locals);
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  if (!tenant || !database || !platformDb || !metaConnectOffered(env, tenant)) {
    return json({ success: false, error: "Hubungkan dengan Meta belum tersedia untuk toko ini." }, 404);
  }
  const credential = locals.admin && !locals.admin.readOnly ? await getAdminCredential(database, locals.admin.username) : null;
  if (!credential) return json({ success: false, error: "Masuk ulang, lalu coba lagi." }, 403);
  await ensureControlPlane(platformDb);
  const ticket = await createMetaConnectTicket(platformDb, {
    tenantId: tenant.tenantId,
    returnOrigin: url.origin,
    credential: { id: credential.id, updatedAt: credential.updatedAt },
  });
  return json({ success: true, data: { url: `${platformSiteUrl(env)}${META_CONNECT_PAGE}?ticket=${ticket}` } });
};

/** "Putuskan": works even after the feature is switched off, for a store already connected. */
export const DELETE: APIRoute = async ({ locals }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  const tenant = locals.tenantContext;
  const database = tenantDatabase(locals);
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  if (!tenant || !database || !platformDb) return json({ success: false, error: "Database konfigurasi belum tersedia." }, 503);
  await ensureControlPlane(platformDb);
  const result = await disconnectMeta(env, tenant.tenantId, database);
  if (!result.disconnected) return json({ success: false, error: "Toko ini tidak terhubung lewat login Meta." }, 409);
  return json({ success: true, message: "Meta sudah diputuskan dari toko ini.", data: result });
};

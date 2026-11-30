import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { sendTestAlert } from "../../../../platform/notify.ts";

export const prerender = false;

const HEADERS = { "cache-control": "private, no-store" };

/**
 * OBS-4 / T-44: platform_owner sends one audited test notice to
 * `PLATFORM_ALERT_WEBHOOK_URL` to verify live delivery before onboarding sellers.
 */
export const POST: APIRoute = async ({ locals }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  const user = locals.platformUser;
  if (!platformDb || !user) return Response.json({ success: false, error: "Unauthorized" }, { status: 401, headers: HEADERS });
  if (user.role !== "platform_owner") {
    return Response.json({ success: false, error: "Hanya pemilik platform yang dapat menguji webhook notifikasi." }, { status: 403, headers: HEADERS });
  }
  const result = await sendTestAlert(env, platformDb, user.email);
  if (!result.ok) {
    return Response.json({ success: false, error: result.error }, { status: result.status, headers: HEADERS });
  }
  return Response.json({ success: true, message: result.message }, { status: 200, headers: HEADERS });
};

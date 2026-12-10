import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { createVoucher } from "../../../../platform/vouchers.ts";

export const prerender = false;

const noStore = { "cache-control": "private, no-store" };

/** BILL-8: create a code, `platform_owner` only (403 for anyone else). */
export const POST: APIRoute = async ({ request, locals }) => {
  const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
  if (!platformDb) return Response.json({ success: false, error: "Unavailable" }, { status: 503, headers: noStore });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await createVoucher(platformDb, locals.platformUser, body && typeof body === "object" ? body : {});
  if (!result.ok) return Response.json({ success: false, error: result.error }, { status: result.status, headers: noStore });
  return Response.json({ success: true, message: result.message, data: result.value }, { status: 201, headers: noStore });
};

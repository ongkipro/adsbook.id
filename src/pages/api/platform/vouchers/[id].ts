import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { disableVoucher } from "../../../../platform/vouchers.ts";

export const prerender = false;

const noStore = { "cache-control": "private, no-store" };

/** BILL-8: `{ op: "disable" }`, `platform_owner` only (403 for anyone else). */
export const POST: APIRoute = async ({ request, locals, params }) => {
  const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
  if (!platformDb) return Response.json({ success: false, error: "Unavailable" }, { status: 503, headers: noStore });
  const body = (await request.json().catch(() => ({}))) as { op?: unknown } | null;
  if (body?.op !== "disable") return Response.json({ success: false, error: "Aksi tidak dikenal." }, { status: 400, headers: noStore });
  const result = await disableVoucher(platformDb, locals.platformUser, String(params.id ?? ""));
  if (!result.ok) return Response.json({ success: false, error: result.error }, { status: result.status, headers: noStore });
  return Response.json({ success: true, message: result.message }, { headers: noStore });
};

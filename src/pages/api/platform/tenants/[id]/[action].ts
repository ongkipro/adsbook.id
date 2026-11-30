import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../../lib/env.ts";
import { ACTION_ROLES, runTenantAction, type TenantAction } from "../../../../../platform/admin/tenants.ts";

export const prerender = false;

/** API-6: suspend | resume | plan | purge-request | recover | grant-subscription | inspect, by role (AUTHZ-3), each audited (IAM-6). */
export const POST: APIRoute = async ({ request, locals, params, url }) => {
  const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
  const user = locals.platformUser;
  if (!platformDb || !user) return Response.json({ success: false, error: "Unauthorized" }, { status: 401 });
  const action = String(params.action ?? "") as TenantAction;
  if (!(action in ACTION_ROLES)) return Response.json({ success: false, error: "Aksi tidak dikenal." }, { status: 404 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await runTenantAction(platformDb, user, String(params.id ?? ""), action, body);
  if (!result.ok) return Response.json({ success: false, error: result.error }, { status: result.status });
  const data: Record<string, unknown> = {};
  if (result.recoveryToken) {
    // Shown once to the operator, who hands it to the owner out of band (IAM-9).
    data.recovery_token = result.recoveryToken;
  }
  if (result.inspectHandoff) {
    const base = `${url.protocol}//${result.inspectHandoff.host}${url.port ? `:${url.port}` : ""}`;
    data.handoff_url = `${base}/api/handoff`;
    data.handoff_token = result.inspectHandoff.token;
    data.next = result.inspectHandoff.next;
    data.expires_at = result.inspectHandoff.expiresAt;
  }
  return Response.json(
    { success: true, message: result.message, data },
    { headers: { "cache-control": "private, no-store" } },
  );
};

import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { changeOwnPlatformPassword } from "../../../../platform/admin/password.ts";
import { PLATFORM_COOKIE_NAME, PLATFORM_COOKIE_OPTIONS } from "../../../../platform/admin/session.ts";

export const prerender = false;

const noStore = { "cache-control": "private, no-store" };

/**
 * Authenticated platform operator self-service password change.
 * Requires current password + fresh 6-digit TOTP; keeps existing TOTP secret,
 * revokes all open sessions, and clears the platform session cookie.
 */
export const POST: APIRoute = async ({ request, locals, cookies }) => {
  const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
  const user = locals.platformUser;
  if (!platformDb || !user) return Response.json({ success: false, error: "Unauthorized" }, { status: 401, headers: noStore });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ success: false, error: "Payload tidak valid." }, { status: 400, headers: noStore });
  }
  const input = body as Record<string, unknown>;
  const result = await changeOwnPlatformPassword(platformDb, user, {
    current: input.current,
    password: input.password,
    totp: input.totp,
  });
  if (!result.ok) {
    return Response.json({ success: false, error: result.error }, { status: result.status, headers: noStore });
  }
  cookies.delete(PLATFORM_COOKIE_NAME, PLATFORM_COOKIE_OPTIONS);
  return Response.json({ success: true, message: result.message }, { headers: noStore });
};

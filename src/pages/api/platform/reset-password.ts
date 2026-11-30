import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../lib/env.ts";
import { getClientIp } from "../../../lib/rate-limit.ts";
import { completePlatformPasswordReset, requestPlatformPasswordReset } from "../../../platform/admin/password.ts";

export const prerender = false;

const noStore = { "cache-control": "private, no-store" };

/**
 * Public platform operator forgotten-password endpoint (app.adsbook.id/platform/reset-password).
 * Strict same-origin CSRF is enforced by `platformGuard` before this runs.
 * - `action: "request_code"` mails an 8-digit code via Cloudflare Email Sending (non-enumerating).
 * - `action: "reset"` verifies BOTH the 8-digit email code AND a fresh 6-digit TOTP code.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ success: false, error: "Payload tidak valid." }, { status: 400, headers: noStore });
  }
  const input = body as Record<string, unknown>;
  const ip = getClientIp(request.headers);

  if (input.action === "request_code") {
    const result = await requestPlatformPasswordReset(env, { email: input.email, turnstileToken: input.turnstile_token }, ip);
    if (result.status !== 200) {
      return Response.json(
        { success: false, error: result.error, errors: result.errors ?? {} },
        { status: result.status, headers: noStore },
      );
    }
    return Response.json({ success: true, challenge_id: result.challengeId }, { status: 200, headers: noStore });
  }

  if (input.action === "reset") {
    const result = await completePlatformPasswordReset(
      env,
      {
        email: input.email,
        challengeId: input.challenge_id,
        emailCode: input.email_code,
        totp: input.totp,
        password: input.password,
        turnstileToken: input.turnstile_token,
      },
      ip,
    );
    if (result.status !== 200) {
      return Response.json(
        { success: false, error: result.error, errors: result.errors ?? {} },
        { status: result.status, headers: noStore },
      );
    }
    return Response.json({ success: true, message: result.message }, { status: 200, headers: noStore });
  }

  return Response.json({ success: false, error: "Aksi tidak dikenal." }, { status: 400, headers: noStore });
};

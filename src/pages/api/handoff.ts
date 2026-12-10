import type { APIRoute } from "astro";
import { getAdminCredentialById, isDefaultAdminCredential } from "../../lib/admin-credentials.ts";
import { storeAdminSession } from "../../lib/admin-session.ts";
import { SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS, SESSION_TTL_SECONDS, signJwt } from "../../lib/auth.ts";
import { resolveAuthSecret } from "../../lib/auth-secret.ts";
import { getRuntimeEnv } from "../../lib/env.ts";
import { tenantDatabase } from "../../lib/tenant-database.ts";
import { consumeInspectHandoff, consumeSessionHandoff, HANDOFF_FETCH_SITE_HEADER, HANDOFF_ORIGIN_HEADER, isPlatformHandoffOrigin } from "../../platform/handoff.ts";
import { platformSecret } from "../../platform/admin/session.ts";
import { INSPECT_COOKIE_NAME, INSPECT_COOKIE_OPTIONS, INSPECT_SESSION_MS, signInspectCookie } from "../../platform/inspect.ts";
import { platformHosts } from "../../platform/host.ts";
import { BRAND_MARK, BRAND_WORDMARK } from "../../lib/brand-assets.ts";

export const prerender = false;

/** Safe post-signup, post-login, and read-only inspect destinations on the seller's own admin surface. */
export function resolveHandoffTarget(raw: unknown): string {
  if (typeof raw !== "string") return "/admin/dashboard";
  const trimmed = raw.trim();
  if (/^\/admin\/(?:setup|dashboard|products|landing-pages|billing|orders|ads|profile)(?:\?[A-Za-z0-9=&_-]{1,64})?$/.test(trimmed)) {
    return trimmed;
  }
  return "/admin/dashboard";
}

/**
 * Any failure: 401, no session, one way forward. A refused token says nothing
 * about where it came from (an unknown, used or expired token reads the same),
 * so the page must fit both doors: a new store's first sign-in after /daftar
 * and an ordinary sign-in from adsbook.id/masuk. It used to address only the
 * first ("the email and password you just registered"), which misread every
 * ordinary sign-in that took longer than two minutes.
 */
export const HANDOFF_REFUSED_TITLE = "Sesi masuk sudah berakhir";

export function handoffRefusedPage(): Response {
  return new Response(
    `<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><link rel="icon" type="image/svg+xml" href="${BRAND_MARK}">
<title>${HANDOFF_REFUSED_TITLE} - adsbook.id</title>
<body style="font-family:ui-sans-serif,system-ui,sans-serif;background:#f8fafc;margin:0;padding:12vh 1rem;color:#0f172a">
<main style="max-width:30rem;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:1.75rem">
<img src="${BRAND_WORDMARK}" alt="adsbook.id" width="126" height="20" style="display:block;height:20px;width:auto">
<h1 style="margin:0.9rem 0 0;font-size:1.3rem;line-height:1.25">${HANDOFF_REFUSED_TITLE}</h1>
<p style="margin:0.75rem 0 1.25rem;color:#475569;line-height:1.55">Tautan masuk otomatis hanya berlaku beberapa menit dan sekali pakai. Masuk lagi dengan email atau username dan password Anda.</p>
<a href="/hello" style="display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0.6rem 1.2rem;border-radius:8px;background:#2563eb;color:#fff;font-weight:700;text-decoration:none">Masuk lagi</a>
</main></body></html>`,
    { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

const refused = handoffRefusedPage;

/**
 * API-8 / IAM-8: redeem a handoff on the seller host and start a session — a
 * signup's for the owner, a login's (adsbook.id/masuk) for exactly the user it
 * names, owner or staff. The token is in the POST body only; the request log
 * keeps the route pattern, never a body or query.
 */
export const POST: APIRoute = async ({ request, locals, cookies, redirect }) => {
  const env = getRuntimeEnv(locals) as Record<string, unknown> | undefined;
  const tenant = locals.tenantContext;
  const platformDb = env?.PLATFORM_DB as D1Database | undefined;
  const database = tenantDatabase(locals);
  if (!tenant || tenant.hostKind !== "subdomain" || !platformDb || !database) return refused();
  const hosts = platformHosts(typeof env?.PLATFORM_HOSTS === "string" ? env.PLATFORM_HOSTS : null);
  // The browser's Origin, moved here by the Worker entry (prepareHandoffRequest).
  if (!isPlatformHandoffOrigin(request.headers.get(HANDOFF_ORIGIN_HEADER), request.headers.get(HANDOFF_FETCH_SITE_HEADER), hosts)) return refused();

  const form = await request.formData().catch(() => null);
  const rawToken = form?.get("token");
  const consumed = await consumeSessionHandoff(platformDb, rawToken, tenant.host);
  if (!consumed) {
    // Audited `platform_owner` read-only inspection handoff: signed with
    // `PLATFORM_AUTH_SECRET`, isolated in `__Host-adsbook_inspect`, clears any
    // seller session cookie on this host.
    const inspected = await consumeInspectHandoff(platformDb, rawToken, tenant.host);
    if (!inspected || inspected.tenantId !== tenant.tenantId) return refused();
    const secret = platformSecret(env);
    if (!secret) return refused();
    const [active, operator] = await Promise.all([
      platformDb
        .prepare("SELECT 1 AS yes FROM tenants WHERE id = ? AND status = 'active'")
        .bind(inspected.tenantId)
        .first<{ yes: number }>(),
      platformDb
        .prepare("SELECT id, email FROM platform_users WHERE id = ? AND role = 'platform_owner' AND disabled_at IS NULL LIMIT 1")
        .bind(inspected.operatorId)
        .first<{ id: string; email: string }>(),
    ]);
    if (!active || !operator) return refused();
    const { token } = await signInspectCookie(secret, {
      tenantId: tenant.tenantId,
      host: tenant.host,
      operatorId: operator.id,
      operatorEmail: operator.email,
    });
    cookies.delete?.(SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
    cookies.set(INSPECT_COOKIE_NAME, token, {
      ...INSPECT_COOKIE_OPTIONS,
      maxAge: Math.floor(INSPECT_SESSION_MS / 1000),
    });
    return redirect(resolveHandoffTarget(form?.get("next")), 303);
  }
  if (consumed.tenantId !== tenant.tenantId) return refused();

  const active = await platformDb
    .prepare("SELECT 1 AS yes FROM tenants WHERE id = ? AND status = 'active'")
    .bind(consumed.tenantId)
    .first<{ yes: number }>();
  if (!active || !consumed.credential) return refused();
  // Exactly the credential revision the token was issued for: a password reset, a
  // role change, or a credential deleted and made again since then voids it.
  const credential = await getAdminCredentialById(database, consumed.credential.id);
  const secret = await resolveAuthSecret(database, consumed.tenantId);
  if (
    !credential ||
    credential.username !== consumed.credential.username ||
    credential.updatedAt !== consumed.credential.updatedAt ||
    isDefaultAdminCredential(credential) ||
    secret.length < 32
  ) return refused();
  if (consumed.purpose === "signup" && credential.role !== "owner") return refused();

  const { token, session } = await signJwt({ username: credential.username, role: credential.role }, secret);
  await storeAdminSession(database, session, credential);
  cookies.delete?.(INSPECT_COOKIE_NAME, INSPECT_COOKIE_OPTIONS);
  cookies.set(SESSION_COOKIE_NAME, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_TTL_SECONDS });
  // As /hello: a user who must change the password goes there first.
  return redirect(credential.mustChangePassword ? "/admin/profile" : resolveHandoffTarget(form?.get("next")), 303);
};

/**
 * Dev-only console sign-in through Cloudflare Access (ADR-047). When both
 * `PLATFORM_ACCESS_TEAM_DOMAIN` and `PLATFORM_ACCESS_AUD` are set (only in
 * `env.dev` of wrangler.jsonc), a request whose `Cf-Access-Jwt-Assertion`
 * verifies (RS256 against the team's certs, `iss`, `aud`, `exp`, `nbf`) is
 * signed in as the active `platform_users` row with the token's email. With
 * either variable missing, as in production, this returns null and the
 * password + TOTP session is the only way in.
 *
 * Source: developers.cloudflare.com/cloudflare-one/access-controls/applications/
 * http-apps/authorization-cookie/validating-json/ (read 2026-12-19).
 */
import type { PlatformUser } from "./session.ts";

type Jwk = JsonWebKey & { kid?: string };
type Claims = { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown; email?: unknown };

const SKEW_S = 60;
const CERTS_TTL_MS = 10 * 60 * 1000;
const certsCache = new Map<string, { at: number; keys: Jwk[] }>();

const decoder = new TextDecoder();
function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
const base64UrlJson = (value: string) => JSON.parse(decoder.decode(base64UrlBytes(value)));

export type FetchCerts = (url: string) => Promise<{ keys?: Jwk[] }>;
const defaultFetchCerts: FetchCerts = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`access certs ${response.status}`);
  return response.json();
};

async function signingKey(teamDomain: string, kid: string, fetchCerts: FetchCerts, now: number): Promise<Jwk | null> {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const cached = certsCache.get(url);
  let keys = cached && now - cached.at < CERTS_TTL_MS ? cached.keys : null;
  // An unknown kid after a rotation refetches once.
  if (!keys || !keys.some((key) => key.kid === kid)) {
    keys = (await fetchCerts(url)).keys ?? [];
    certsCache.set(url, { at: now, keys });
  }
  return keys.find((key) => key.kid === kid) ?? null;
}

/** The verified Access email for this request, or null. Never throws. */
export async function verifyAccessEmail(
  env: Record<string, unknown>,
  request: Request,
  now = Date.now(),
  fetchCerts: FetchCerts = defaultFetchCerts,
): Promise<string | null> {
  const team = typeof env.PLATFORM_ACCESS_TEAM_DOMAIN === "string" ? env.PLATFORM_ACCESS_TEAM_DOMAIN.trim().toLowerCase() : "";
  const aud = typeof env.PLATFORM_ACCESS_AUD === "string" ? env.PLATFORM_ACCESS_AUD.trim() : "";
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team) || !aud) return null;
  const token = request.headers.get("cf-access-jwt-assertion") ?? "";
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = base64UrlJson(parts[0]) as { alg?: unknown; kid?: unknown };
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const jwk = await signingKey(team, header.kid, fetchCerts, now);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64UrlBytes(parts[2]), signed))) return null;
    const claims = base64UrlJson(parts[1]) as Claims;
    const seconds = now / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== `https://${team}`) return null;
    if (!audiences.includes(aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp + SKEW_S < seconds) return null;
    if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > seconds) return null;
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    return email || null;
  } catch {
    return null;
  }
}

/** The active platform user matching a verified Access email, or null. */
export async function accessPlatformUser(
  env: Record<string, unknown>,
  request: Request,
  now = Date.now(),
  fetchCerts: FetchCerts = defaultFetchCerts,
): Promise<PlatformUser | null> {
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  if (!platformDb) return null;
  const email = await verifyAccessEmail(env, request, now, fetchCerts);
  if (!email) return null;
  const row = await platformDb
    .prepare("SELECT id, email, role FROM platform_users WHERE lower(trim(email)) = ? AND disabled_at IS NULL LIMIT 1")
    .bind(email)
    .first<PlatformUser>();
  return row ?? null;
}

/**
 * Platform owner read-only store admin inspection (`Pantau admin toko`).
 *
 * Lets a `platform_owner` open a seller's `/admin/*` panel (and preview an
 * unready storefront) directly from `/platform/tenants/[id]` after recording an
 * audited reason in `tenant_events` (`platform_inspect_started`), strictly in
 * read-only mode so compliance / prohibited-goods review can never mutate a
 * seller's orders, catalogue, credentials, settings, or trigger external
 * provider calls.
 *
 * Security invariants:
 * - Cookie `__Host-adsbook_inspect` is signed with an HKDF key derived from
 *   `PLATFORM_AUTH_SECRET` (never the tenant's `install_secrets`), bound to
 *   `{ tenantId, host, operatorId, operatorEmail, jti, iat, exp, readOnly: true }`.
 * - 30-minute hard TTL; every request re-checks `PLATFORM_DB.platform_users`
 *   that `operatorId` is still an active `platform_owner` (instant revocation
 *   on disable or demotion).
 * - Middleware enforces `inspectRefusal` BEFORE any route handler runs: default
 *   deny on all POST/PUT/PATCH/DELETE (except `/api/admin/logout` and
 *   `/api/handoff`) plus external-provider-reading GET endpoints.
 */
import type { TenantContext } from "./control-plane.ts";
import { platformSecret } from "./admin/session.ts";

export const INSPECT_COOKIE_NAME = "__Host-adsbook_inspect";
export const INSPECT_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
} as const;

export const INSPECT_SESSION_MS = 30 * 60 * 1000;
export const INSPECT_READ_ONLY_MESSAGE =
  "Mode pantau platform (read-only): perubahan data dan pemanggilan provider eksternal dinonaktifkan.";

const INSPECT_HKDF_SALT = "adsbook.id";
const INSPECT_HKDF_INFO = "adsbook.id/platform-inspect-session/v1";

/** Unsafe paths still permitted during inspection: exit or fresh handoff redemption. */
const INSPECT_UNSAFE_ALLOWED = new Set(["/api/admin/logout", "/api/handoff"]);

/**
 * GET routes blocked during read-only inspection:
 * - external paid/rate-limited provider lookups (mirrors demo.ts + admin payment-methods),
 * - bulk buyer-PII CSV export (UU PDP minimization),
 * - domain host refresh (`GET /api/admin/domains/<host>` mutates `tenant_hosts` and calls Cloudflare;
 *   the exact list `GET /api/admin/domains` stays readable).
 */
const INSPECT_BLOCKED_GETS = [
  "/api/locations",
  "/api/shipping-rates",
  "/api/shipping-options",
  "/api/payment-methods",
  "/api/v1/geo",
  "/api/admin/check",
  "/api/admin/ongkir",
  "/api/admin/orders/export",
];

/** Sub-path prefixes whose child GET routes perform external calls or mutations, while the root list stays readable. */
const INSPECT_BLOCKED_GET_SUBPATHS = ["/api/admin/domains/"];

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type InspectSessionPayload = {
  tenantId: string;
  host: string;
  operatorId: string;
  operatorEmail: string;
  jti: string;
  iat: number;
  exp: number;
  readOnly: true;
};

export type ActiveInspectSession = {
  tenantId: string;
  host: string;
  operatorId: string;
  operatorEmail: string;
  expiresAt: string;
  readOnly: true;
};

function encodeBase64Url(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = "=".repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(atob(normalized + padding), (char) => char.charCodeAt(0));
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function deriveInspectKey(secret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(INSPECT_HKDF_SALT),
      info: new TextEncoder().encode(INSPECT_HKDF_INFO),
    },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

export async function signInspectCookie(
  secret: string,
  input: { tenantId: string; host: string; operatorId: string; operatorEmail: string },
  now = new Date(),
): Promise<{ token: string; payload: InspectSessionPayload }> {
  if (secret.length < 32) throw new Error("PLATFORM_AUTH_SECRET must be at least 32 characters.");
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + Math.floor(INSPECT_SESSION_MS / 1000);
  const payload: InspectSessionPayload = {
    tenantId: input.tenantId,
    host: input.host.toLowerCase(),
    operatorId: input.operatorId,
    operatorEmail: input.operatorEmail.toLowerCase(),
    jti: crypto.randomUUID(),
    iat,
    exp,
    readOnly: true,
  };
  const body = encodeBase64Url(JSON.stringify(payload));
  const key = await deriveInspectKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return { token: `${body}.${encodeBase64Url(sig)}`, payload };
}

export async function verifyInspectCookie(
  secret: string,
  rawToken: string,
  now = new Date(),
): Promise<InspectSessionPayload | null> {
  try {
    if (secret.length < 32 || !rawToken) return null;
    const parts = rawToken.split(".");
    if (parts.length !== 2) return null;
    const [encodedBody, encodedSig] = parts;
    if (!encodedBody || !encodedSig) return null;

    const key = await deriveInspectKey(secret);
    const expectedSig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encodedBody)));
    const actualSig = decodeBase64Url(encodedSig);
    if (!constantTimeEqual(actualSig, expectedSig)) return null;

    const parsed = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedBody))) as Partial<InspectSessionPayload>;
    const nowSec = Math.floor(now.getTime() / 1000);
    if (
      parsed.readOnly !== true ||
      typeof parsed.tenantId !== "string" || !parsed.tenantId ||
      typeof parsed.host !== "string" || !parsed.host ||
      typeof parsed.operatorId !== "string" || !parsed.operatorId ||
      typeof parsed.operatorEmail !== "string" || !parsed.operatorEmail ||
      typeof parsed.jti !== "string" || !parsed.jti ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSec ||
      parsed.exp - parsed.iat > Math.floor(INSPECT_SESSION_MS / 1000) + 60
    ) {
      return null;
    }
    return parsed as InspectSessionPayload;
  } catch {
    return null;
  }
}

export function hasInspectCookie(request: Request): boolean {
  return (request.headers.get("cookie") ?? "").includes(`${INSPECT_COOKIE_NAME}=`);
}

export function readInspectCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${INSPECT_COOKIE_NAME}=`)) continue;
    const value = trimmed.slice(INSPECT_COOKIE_NAME.length + 1).trim();
    return value ? decodeURIComponent(value) : null;
  }
  return null;
}

/**
 * Verifies the `__Host-adsbook_inspect` cookie, checks cryptographic tenant +
 * host binding, and confirms against `PLATFORM_DB.platform_users` that the
 * operator is still an active `platform_owner`. Returns null on any failure.
 */
export async function resolveInspectSession(
  env: Record<string, unknown> | null | undefined,
  request: Request,
  tenant: Pick<TenantContext, "tenantId" | "host">,
  now = new Date(),
): Promise<ActiveInspectSession | null> {
  const raw = readInspectCookie(request);
  if (!raw) return null;
  const secret = platformSecret(env);
  const platformDb = env?.PLATFORM_DB as D1Database | undefined;
  if (!secret || !platformDb?.prepare) return null;

  const payload = await verifyInspectCookie(secret, raw, now);
  if (!payload) return null;
  if (payload.tenantId !== tenant.tenantId || payload.host !== tenant.host.toLowerCase()) return null;

  const operator = await platformDb
    .prepare("SELECT id, email FROM platform_users WHERE id = ? AND role = 'platform_owner' AND disabled_at IS NULL LIMIT 1")
    .bind(payload.operatorId)
    .first<{ id: string; email: string }>();
  if (!operator) return null;

  return {
    tenantId: payload.tenantId,
    host: payload.host,
    operatorId: operator.id,
    operatorEmail: operator.email,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
    readOnly: true,
  };
}

/**
 * Default-deny enforcement for read-only inspection sessions: blocks every
 * non-safe HTTP method except logout/handoff, plus GET endpoints that call
 * external providers, mutate state (`GET /api/admin/domains/<host>`), or bulk
 * export buyer PII CSVs.
 */
export function inspectRefusal(pathname: string, method: string): Response | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const blockedGet =
    INSPECT_BLOCKED_GETS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ||
    INSPECT_BLOCKED_GET_SUBPATHS.some((prefix) => path.startsWith(prefix));
  const unsafe = !SAFE_METHODS.has(method.toUpperCase()) && !INSPECT_UNSAFE_ALLOWED.has(path);
  if (!blockedGet && !unsafe) return null;
  return new Response(
    JSON.stringify({ success: false, error: INSPECT_READ_ONLY_MESSAGE, code: "READ_ONLY_INSPECT" }),
    {
      status: 403,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    },
  );
}

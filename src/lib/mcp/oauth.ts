/**
 * The store host's own OAuth 2.1 authorization server for MCP clients
 * (ADR-044 decision 6, PR-37, T-61).
 *
 * Issuer = the request origin; the protected resource is `<origin>/api/mcp`.
 * Everything lives in the tenant store (`mcp_clients`, `mcp_grants`,
 * `mcp_tokens`), so a client, code or token of one store is unknown on every
 * other store, and an access token is also bound to the exact host it was
 * issued for (a store's subdomain and its custom domain are different
 * resources). Public clients only (`token_endpoint_auth_method: none`), PKCE
 * S256 required, codes and refresh tokens spent by one conditional UPDATE,
 * refresh tokens rotate, and a replayed refresh token kills the grant's tokens.
 */
import { MCP_PERMISSIONS, parseMcpPermissions, roleAllows, type McpPermission } from "./grants.ts";
import type { AdminRole } from "../auth.ts";

export const MCP_ROUTE = "/api/mcp";
export const CODE_TTL_SECONDS = 10 * 60;
export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME = 100;

export const resourceFor = (origin: string) => `${origin}${MCP_ROUTE}`;

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...extra },
  });
}

export const oauthError = (error: string, description: string, status = 400) =>
  jsonResponse({ error, error_description: description }, status);

/** RFC 9728. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: resourceFor(origin),
    authorization_servers: [origin],
    scopes_supported: [...MCP_PERMISSIONS],
    bearer_methods_supported: ["header"],
    resource_name: "adsbook.id MCP",
  };
}

/** RFC 8414. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...MCP_PERMISSIONS],
    authorization_response_iss_parameter_supported: true,
  };
}

/** The 401 that sends an MCP client to the metadata (RFC 9728 §5.1). */
export function unauthorizedResponse(origin: string, error?: "invalid_token"): Response {
  const metadata = `${origin}/.well-known/oauth-protected-resource${MCP_ROUTE}`;
  const challenge = `Bearer resource_metadata="${metadata}"${error ? `, error="${error}"` : ""}`;
  return jsonResponse({ error: error ?? "unauthorized" }, 401, { "www-authenticate": challenge });
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(prefix: string): string {
  return prefix + base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function pkceS256(verifier: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A redirect URI a public client may register: https, or http on a loopback address (RFC 8252 §7.3). */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/**
 * RFC 8252 §7.3: a native client may come back on another port of the same loopback
 * host; host, path and query still match. `localhost` is our addition to the RFC's IP literals.
 */
function matchesLoopbackRedirect(registered: string[], redirectUri: string): boolean {
  // On the raw string: URL parsing hides an empty user info ("http://@127.0.0.1") and a bare "#".
  if (!/^http:\/\/[\w.:[\]]+(?:[/?][^#]*)?$/i.test(redirectUri) || !isAllowedRedirectUri(redirectUri)) return false;
  const requested = new URL(redirectUri);
  return registered.some((entry) => {
    if (!isAllowedRedirectUri(entry)) return false;
    const known = new URL(entry);
    return (
      known.protocol === "http:" &&
      known.hostname === requested.hostname &&
      known.pathname === requested.pathname &&
      known.search === requested.search
    );
  });
}

/** RFC 7591 dynamic client registration. */
export async function registerClient(db: D1Database, body: unknown, nowMs: number): Promise<Response> {
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "JSON body required.");
  const input = body as Record<string, unknown>;
  const redirectUris = input.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every(isAllowedRedirectUri)
  ) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be 1-5 https or loopback http URLs.");
  }
  const method = input.token_endpoint_auth_method ?? "none";
  if (method !== "none") return oauthError("invalid_client_metadata", "Only public clients (token_endpoint_auth_method none).");
  const rawName = typeof input.client_name === "string" ? input.client_name.trim() : "";
  const name = (rawName || "MCP client").slice(0, MAX_CLIENT_NAME);
  const clientId = randomToken("mcpc_");
  await db
    .prepare("INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, name, JSON.stringify(redirectUris), iso(nowMs))
    .run();
  return jsonResponse(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(nowMs / 1000),
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
  );
}

export type AuthorizeRequest = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  requested: McpPermission[];
};

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest }
  /** `redirect` is set once the client and redirect URI are trusted; before that the error is shown, never redirected. */
  | { ok: false; error: string; description: string; redirect?: string };

export function errorRedirect(redirectUri: string, origin: string, error: string, state: string, description?: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  if (description) url.searchParams.set("error_description", description);
  if (state) url.searchParams.set("state", state);
  url.searchParams.set("iss", origin);
  return url.toString();
}

/** Validates an authorization request (GET query or the consent form, which repeats it). */
export async function checkAuthorizeRequest(
  db: D1Database,
  params: URLSearchParams,
  origin: string,
): Promise<AuthorizeCheck> {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const state = params.get("state") ?? "";
  const client = clientId
    ? await db.prepare("SELECT name, redirect_uris FROM mcp_clients WHERE id = ?").bind(clientId).first<{ name: string; redirect_uris: string }>()
    : null;
  if (!client) return { ok: false, error: "invalid_client", description: "Aplikasi ini belum terdaftar di toko ini." };
  let registered: string[] = [];
  try {
    registered = JSON.parse(client.redirect_uris);
  } catch {
    registered = [];
  }
  if (!Array.isArray(registered)) registered = [];
  if (!registered.includes(redirectUri) && !matchesLoopbackRedirect(registered, redirectUri)) {
    return { ok: false, error: "invalid_request", description: "Alamat kembali (redirect_uri) tidak cocok dengan pendaftaran aplikasi." };
  }
  const fail = (error: string, description: string): AuthorizeCheck => ({
    ok: false,
    error,
    description,
    redirect: errorRedirect(redirectUri, origin, error, state, description),
  });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code.");
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method S256 is required.");
  }
  const resource = params.get("resource");
  if (resource !== null && resource !== resourceFor(origin)) return fail("invalid_target", "Unknown resource for this host.");
  const scope = (params.get("scope") ?? "").trim();
  const requested = scope ? parseMcpPermissions(scope) : [...MCP_PERMISSIONS];
  if (requested.length === 0) return fail("invalid_scope", "Unknown scope.");
  return { ok: true, request: { clientId, clientName: client.name, redirectUri, state, codeChallenge, requested } };
}

/** What the consent page may offer this user: requested ∩ role ∩ store-offered. */
export function offerablePermissions(requested: readonly McpPermission[], role: AdminRole, offered: readonly McpPermission[]): McpPermission[] {
  return requested.filter((permission) => roleAllows(role, permission) && offered.includes(permission));
}

/** Consent approved and the grant stored: mint the code and build the client redirect. */
export async function issueAuthorizationCode(
  db: D1Database,
  input: { grantId: string; request: AuthorizeRequest; origin: string; nowMs: number },
): Promise<string> {
  const code = randomToken("mcpcode_");
  await db
    .prepare(
      `INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, created_at, code_challenge, redirect_uri, resource)
       VALUES (?, 'code', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await sha256Hex(code),
      input.grantId,
      iso(input.nowMs + CODE_TTL_SECONDS * 1000),
      iso(input.nowMs),
      input.request.codeChallenge,
      input.request.redirectUri,
      resourceFor(input.origin),
    )
    .run();
  const url = new URL(input.request.redirectUri);
  url.searchParams.set("code", code);
  if (input.request.state) url.searchParams.set("state", input.request.state);
  url.searchParams.set("iss", input.origin);
  return url.toString();
}

type SpentRow = {
  grant_id: string;
  code_challenge: string | null;
  redirect_uri: string | null;
  resource: string | null;
  client_id: string | null;
  permissions: string | null;
  live: number | null;
};

/** Spend a code or refresh token exactly once: one UPDATE, so two racing requests cannot both win. */
async function spend(db: D1Database, token: string, kind: "code" | "refresh", nowIso: string): Promise<SpentRow | null> {
  const hash = await sha256Hex(token);
  const spent = await db
    .prepare(
      `UPDATE mcp_tokens SET consumed_at = ?
       WHERE token_hash = ? AND kind = ? AND consumed_at IS NULL AND expires_at > ?
       RETURNING grant_id, code_challenge, redirect_uri, resource`,
    )
    .bind(nowIso, hash, kind, nowIso)
    .first<Pick<SpentRow, "grant_id" | "code_challenge" | "redirect_uri" | "resource">>();
  if (!spent) {
    // A spent code or refresh token presented again: someone holds a copy.
    // End every token of that grant (OAuth 2.1 §4.3.1 refresh token reuse).
    const replay = await db
      .prepare("SELECT grant_id FROM mcp_tokens WHERE token_hash = ? AND kind = ? AND consumed_at IS NOT NULL")
      .bind(hash, kind)
      .first<{ grant_id: string }>();
    if (replay) await db.prepare("DELETE FROM mcp_tokens WHERE grant_id = ?").bind(replay.grant_id).run();
    return null;
  }
  const grant = await db
    .prepare("SELECT client_id, permissions, revoked_at IS NULL AS live FROM mcp_grants WHERE id = ?")
    .bind(spent.grant_id)
    .first<{ client_id: string; permissions: string; live: number }>();
  return { ...spent, client_id: grant?.client_id ?? null, permissions: grant?.permissions ?? null, live: grant?.live ?? null };
}

async function issueTokens(db: D1Database, grantId: string, resource: string, scope: string, nowMs: number): Promise<Response> {
  const access = randomToken("mcpat_");
  const refresh = randomToken("mcprt_");
  await db.batch([
    db
      .prepare("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, created_at, resource) VALUES (?, 'access', ?, ?, ?, ?)")
      .bind(await sha256Hex(access), grantId, iso(nowMs + ACCESS_TTL_SECONDS * 1000), iso(nowMs), resource),
    db
      .prepare("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, created_at, resource) VALUES (?, 'refresh', ?, ?, ?, ?)")
      .bind(await sha256Hex(refresh), grantId, iso(nowMs + REFRESH_TTL_SECONDS * 1000), iso(nowMs), resource),
  ]);
  return jsonResponse({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refresh,
    scope: scope.replace(/,/g, " "),
  });
}

/** POST /oauth/token (form-encoded). */
export async function exchangeToken(db: D1Database, form: URLSearchParams, origin: string, nowMs: number): Promise<Response> {
  const nowIso = iso(nowMs);
  const clientId = form.get("client_id") ?? "";
  const resource = form.get("resource");
  if (resource !== null && resource !== resourceFor(origin)) return oauthError("invalid_target", "Unknown resource for this host.");
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError("invalid_request", "code and a valid code_verifier are required.");
    const row = await spend(db, code, "code", nowIso);
    if (
      !row ||
      row.live !== 1 ||
      row.client_id !== clientId ||
      row.redirect_uri !== (form.get("redirect_uri") ?? "") ||
      row.resource !== resourceFor(origin) ||
      row.code_challenge !== (await pkceS256(verifier))
    ) {
      return oauthError("invalid_grant", "The authorization code is invalid, expired or already used.");
    }
    return issueTokens(db, row.grant_id, resourceFor(origin), row.permissions ?? "", nowMs);
  }

  if (grantType === "refresh_token") {
    const row = await spend(db, form.get("refresh_token") ?? "", "refresh", nowIso);
    if (!row || row.live !== 1 || row.client_id !== clientId || row.resource !== resourceFor(origin)) {
      return oauthError("invalid_grant", "The refresh token is invalid, expired or already used.");
    }
    return issueTokens(db, row.grant_id, resourceFor(origin), row.permissions ?? "", nowMs);
  }

  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
}

/** RFC 7009: a client signing out. Always 200, whatever the token was. */
export async function revokeToken(db: D1Database, form: URLSearchParams): Promise<Response> {
  const token = form.get("token") ?? "";
  if (token) {
    const row = await db
      .prepare("SELECT grant_id, kind FROM mcp_tokens WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .first<{ grant_id: string; kind: string }>();
    // A refresh token ends the whole session of that client; an access token only itself.
    if (row?.kind === "refresh") await db.prepare("DELETE FROM mcp_tokens WHERE grant_id = ?").bind(row.grant_id).run();
    else if (row) await db.prepare("DELETE FROM mcp_tokens WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
  return new Response(null, { status: 200, headers: NO_STORE });
}

/**
 * The bearer check on `/api/mcp`. Header only: a token in the query string is
 * refused (MCP authorization spec). Returns the grant id, or null for 401.
 */
export async function verifyAccessToken(db: D1Database, request: Request, origin: string, nowMs: number): Promise<string | null> {
  const url = new URL(request.url);
  if (url.searchParams.has("access_token")) return null;
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header);
  if (!match) return null;
  const row = await db
    .prepare(
      `SELECT t.grant_id FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id
       WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND t.resource = ? AND g.revoked_at IS NULL`,
    )
    .bind(await sha256Hex(match[1]!), iso(nowMs), resourceFor(origin))
    .first<{ grant_id: string }>();
  return row?.grant_id ?? null;
}

export const PERSONAL_TOKEN_TTL_DAYS = 90;

/**
 * T-70 (PR-44): a personal token for scripts and CI. It is a grant like any
 * OAuth client's (client named "Token: <name>"), with one long-lived access
 * token, so revoke, role checks, limits and audit are the same path. It lives
 * only in `mcp_tokens`: headless/ops routes read `developer_api_keys` and
 * never accept it, and `/api/mcp` never reads `developer_api_keys`.
 * Shown once, stored as a hash, bound to this host.
 */
export async function issuePersonalToken(
  db: D1Database,
  input: { name: string; grantId: string; origin: string; nowMs: number },
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken("mcppt_");
  const expiresAt = iso(input.nowMs + PERSONAL_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
  await db
    .prepare("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, created_at, resource) VALUES (?, 'access', ?, ?, ?, ?)")
    .bind(await sha256Hex(token), input.grantId, expiresAt, iso(input.nowMs), resourceFor(input.origin))
    .run();
  return { token, expiresAt };
}

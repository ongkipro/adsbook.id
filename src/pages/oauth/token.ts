// OAuth token endpoint: authorization_code (PKCE S256) and refresh_token (T-61).
import type { APIRoute } from "astro";
import { exchangeToken, oauthError } from "../../lib/mcp/oauth";
export const prerender = false;
export const POST: APIRoute = async ({ locals, request, url }) => {
  const db = locals.tenantDb;
  if (!locals.tenantContext || !db) return new Response("Not Found", { status: 404 });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
    return oauthError("invalid_request", "Use application/x-www-form-urlencoded.");
  }
  return exchangeToken(db, new URLSearchParams(await request.text()), url.origin, Date.now());
};

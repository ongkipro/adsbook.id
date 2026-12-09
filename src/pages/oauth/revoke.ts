// RFC 7009 token revocation, for a client signing out (T-61).
import type { APIRoute } from "astro";
import { revokeToken } from "../../lib/mcp/oauth";
export const prerender = false;
export const POST: APIRoute = async ({ locals, request }) => {
  const db = locals.tenantDb;
  if (!locals.tenantContext || !db) return new Response("Not Found", { status: 404 });
  return revokeToken(db, new URLSearchParams(await request.text()));
};

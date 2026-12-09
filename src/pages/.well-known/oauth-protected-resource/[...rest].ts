// RFC 9728 metadata for this store's MCP endpoint (T-61). Served at the root
// and at the `/api/mcp` suffix, which is where clients look first.
import type { APIRoute } from "astro";
import { jsonResponse, protectedResourceMetadata } from "../../../lib/mcp/oauth";
export const prerender = false;
export const GET: APIRoute = ({ locals, url, params }) => {
  if (!locals.tenantContext || !locals.tenantDb) return new Response("Not Found", { status: 404 });
  if (params.rest && params.rest !== "api/mcp") return new Response("Not Found", { status: 404 });
  return jsonResponse(protectedResourceMetadata(url.origin));
};
